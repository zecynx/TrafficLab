import { desc, eq, sql } from "drizzle-orm";
import type { DrizzleDb } from "../db/client";
import {
  configVersions,
  experimentMetrics,
  experiments,
  metricDefinitions,
  reportSnapshots,
  rollups,
  variants,
  type ExperimentStatus,
  type MetricAggregation,
  type MetricDirection,
} from "../db/schema";
import { zTestTwoProps } from "../stats/tests";
import { uplift } from "../stats/uplift";
import {
  computeSrm,
  evaluateGuardrail,
  suggestConclusion,
  type Conclusion,
  type SrmResult,
  type SrmVariant,
} from "./analyze";
import { loadVariantSums, metricValue } from "./data";

/**
 * The single authoritative report computation for an experiment. Both the
 * live `report.get` action (Task 6) and the snapshot refresh path call this, so
 * there is exactly one set of report semantics.
 */

export interface ReportMetricValue {
  metric_id: string;
  name: string;
  aggregation: MetricAggregation;
  direction: MetricDirection;
  is_guardrail: boolean;
  is_primary: boolean;
  value: number | null;
  numerator: number;
  denominator: number;
  uplift_abs: number | null;
  uplift_rel: number | null;
  p_value: number | null;
  significant: boolean;
}

export interface ReportVariant {
  key: string;
  name: string;
  is_control: boolean;
  metrics: ReportMetricValue[];
}

export interface ReportGuardrail {
  metric_id: string;
  name: string;
  variant_key: string;
  direction: MetricDirection;
  control_value: number | null;
  variant_value: number | null;
  p_value: number | null;
  breached: boolean;
}

export interface ReportAlert {
  type: "srm_breached" | "guardrail_breached";
  text: string;
  metric_id?: string;
  variant_key?: string;
}

export interface ReportDayRange {
  start: string | null;
  end: string | null;
}

export interface ReportPayload {
  experiment_id: string;
  status: ExperimentStatus;
  config_version: number;
  day_range: ReportDayRange;
  primary_metric_id: string | null;
  variants: ReportVariant[];
  srm: SrmResult;
  guardrails: ReportGuardrail[];
  alerts: ReportAlert[];
  suggested_conclusion: Conclusion;
  computed_at: string;
}

/** Raised when the target experiment id does not exist. */
export class ReportTargetNotFoundError extends Error {
  constructor(experimentId: string) {
    super(`experiment not found: ${experimentId}`);
    this.name = "ReportTargetNotFoundError";
  }
}

interface LoadedMetric {
  metricId: string;
  name: string;
  aggregation: MetricAggregation;
  direction: MetricDirection;
  isGuardrail: boolean;
  isPrimary: boolean;
  denominatorEvent: string | null;
}

interface MetricAccumulator {
  numerator: number;
  denominator: number;
  value: number | null;
}

/**
 * Two-sided p-value against the control arm. rate/count are proportions and
 * use the pooled z test; mean metrics have no stored variance accumulator in
 * the rollup schema, so their significance is reported as null rather than a
 * fabricated t statistic.
 */
function significanceFor(
  aggregation: MetricAggregation,
  controlValue: number | null,
  controlDenominator: number,
  variantValue: number | null,
  variantDenominator: number,
): number | null {
  if (aggregation === "mean") return null;
  if (controlValue === null || variantValue === null) return null;
  if (!(controlDenominator > 0) || !(variantDenominator > 0)) return null;

  const result = zTestTwoProps(
    controlValue,
    controlDenominator,
    variantValue,
    variantDenominator,
  );
  return Number.isFinite(result.p) ? result.p : null;
}

function isSignificant(p: number | null): boolean {
  return p !== null && Number.isFinite(p) && p < 0.05;
}

/** Variant sub-interval length clamped to the experiment range. */
function inRangeLength(
  variant: { subStart: number; subEnd: number },
  rangeStart: number,
  rangeEnd: number,
): number {
  return Math.max(
    0,
    Math.min(variant.subEnd, rangeEnd) - Math.max(variant.subStart, rangeStart),
  );
}

/**
 * Compute the full report payload for one experiment.
 *
 * The variant list is loaded from the `variants` table (never from observed
 * rollups), so arms with no traffic stay visible with zeroed accumulators.
 * SRM ignores zero-width variants: a malformed zero-length arm would otherwise
 * make every expected share degenerate and hide a real mismatch elsewhere.
 */
export async function computeReport(
  db: DrizzleDb,
  experimentId: string,
): Promise<ReportPayload> {
  const [experiment] = await db
    .select()
    .from(experiments)
    .where(eq(experiments.id, experimentId))
    .limit(1);
  if (experiment === undefined) {
    throw new ReportTargetNotFoundError(experimentId);
  }

  const [
    variantRows,
    metricRows,
    sums,
    versionRows,
    rangeRows,
  ] = await Promise.all([
    db
      .select()
      .from(variants)
      .where(eq(variants.experimentId, experimentId))
      .orderBy(variants.subStart, variants.id),
    db
      .select({
        metricId: experimentMetrics.metricId,
        name: metricDefinitions.name,
        aggregation: metricDefinitions.aggregation,
        direction: metricDefinitions.direction,
        isGuardrail: metricDefinitions.isGuardrail,
        isPrimary: experimentMetrics.isPrimary,
        denominatorEvent: metricDefinitions.denominatorEvent,
      })
      .from(experimentMetrics)
      .innerJoin(
        metricDefinitions,
        eq(experimentMetrics.metricId, metricDefinitions.id),
      )
      .where(eq(experimentMetrics.experimentId, experimentId))
      .orderBy(
        desc(experimentMetrics.isPrimary),
        experimentMetrics.createdAt,
        experimentMetrics.metricId,
      ),
    loadVariantSums(db, experimentId),
    db
      .select({ version: sql<number | null>`max(${configVersions.version})` })
      .from(configVersions)
      .where(eq(configVersions.experimentId, experimentId)),
    db
      .select({
        start: sql<string | null>`min(${rollups.day})`,
        end: sql<string | null>`max(${rollups.day})`,
      })
      .from(rollups)
      .where(eq(rollups.experimentId, experimentId)),
  ]);

  const metrics: LoadedMetric[] = metricRows.map((row) => ({
    metricId: row.metricId,
    name: row.name,
    aggregation: row.aggregation,
    direction: row.direction,
    isGuardrail: row.isGuardrail,
    isPrimary: row.isPrimary,
    denominatorEvent: row.denominatorEvent,
  }));

  // variantKey → metricId → accumulated numerator/denominator/value.
  const valuesByVariant = new Map<string, Map<string, MetricAccumulator>>();
  for (const variant of variantRows) {
    const byMetric = new Map<string, MetricAccumulator>();
    for (const metric of metrics) {
      const sum = sums.get(variant.key)?.get(metric.metricId) ?? {
        numerator: 0,
        denominator: 0,
      };
      byMetric.set(metric.metricId, {
        numerator: sum.numerator,
        denominator: sum.denominator,
        value: metricValue(metric.aggregation, sum.numerator, sum.denominator),
      });
    }
    valuesByVariant.set(variant.key, byMetric);
  }

  const controlVariant = variantRows.find((variant) => variant.isControl);
  const controlValues = controlVariant
    ? valuesByVariant.get(controlVariant.key) ?? new Map<string, MetricAccumulator>()
    : new Map<string, MetricAccumulator>();

  const reportVariants: ReportVariant[] = variantRows.map((variant) => ({
    key: variant.key,
    name: variant.name,
    is_control: variant.isControl,
    metrics: metrics.map((metric) => {
      const own = valuesByVariant.get(variant.key)?.get(metric.metricId) ?? {
        numerator: 0,
        denominator: 0,
        value: null,
      };

      // The control arm is the baseline: no self-comparison.
      if (variant.isControl) {
        return {
          metric_id: metric.metricId,
          name: metric.name,
          aggregation: metric.aggregation,
          direction: metric.direction,
          is_guardrail: metric.isGuardrail,
          is_primary: metric.isPrimary,
          value: own.value,
          numerator: own.numerator,
          denominator: own.denominator,
          uplift_abs: null,
          uplift_rel: null,
          p_value: null,
          significant: false,
        };
      }

      const control = controlValues.get(metric.metricId) ?? {
        numerator: 0,
        denominator: 0,
        value: null,
      };
      const delta = uplift(own.value, control.value);
      const p = significanceFor(
        metric.aggregation,
        control.value,
        control.denominator,
        own.value,
        own.denominator,
      );

      return {
        metric_id: metric.metricId,
        name: metric.name,
        aggregation: metric.aggregation,
        direction: metric.direction,
        is_guardrail: metric.isGuardrail,
        is_primary: metric.isPrimary,
        value: own.value,
        numerator: own.numerator,
        denominator: own.denominator,
        uplift_abs: delta.abs,
        uplift_rel: delta.rel,
        p_value: p,
        significant: isSignificant(p),
      };
    }),
  }));

  const guardrails: ReportGuardrail[] = [];
  for (const metric of metrics) {
    if (!metric.isGuardrail) continue;
    const control = controlValues.get(metric.metricId) ?? {
      numerator: 0,
      denominator: 0,
      value: null,
    };

    for (const variant of variantRows) {
      if (variant.isControl) continue;
      const own = valuesByVariant.get(variant.key)?.get(metric.metricId) ?? {
        numerator: 0,
        denominator: 0,
        value: null,
      };
      const p = significanceFor(
        metric.aggregation,
        control.value,
        control.denominator,
        own.value,
        own.denominator,
      );

      guardrails.push({
        metric_id: metric.metricId,
        name: metric.name,
        variant_key: variant.key,
        direction: metric.direction,
        control_value: control.value,
        variant_value: own.value,
        p_value: p,
        breached: evaluateGuardrail(
          { direction: metric.direction, isGuardrail: true },
          { value: control.value, denominator: control.denominator },
          { value: own.value, denominator: own.denominator },
          p,
        ),
      });
    }
  }

  // SRM observation is the exposure denominator count: sum the denominators of
  // attached rate/count metrics that use the default `exposure` event.
  const exposureMetricIds = new Set(
    metrics
      .filter(
        (metric) =>
          (metric.aggregation === "rate" || metric.aggregation === "count") &&
          metric.denominatorEvent === null,
      )
      .map((metric) => metric.metricId),
  );

  const srmVariants: SrmVariant[] = variantRows
    .filter(
      (variant) =>
        inRangeLength(variant, experiment.rangeStart, experiment.rangeEnd) > 0,
    )
    .map((variant) => ({
      key: variant.key,
      subStart: variant.subStart,
      subEnd: variant.subEnd,
      isControl: variant.isControl,
    }));

  const observed = new Map<string, number>();
  for (const variant of srmVariants) {
    let count = 0;
    const variantSums = sums.get(variant.key);
    if (variantSums !== undefined) {
      for (const metricId of exposureMetricIds) {
        count += variantSums.get(metricId)?.denominator ?? 0;
      }
    }
    observed.set(variant.key, count);
  }

  const srm = computeSrm(
    srmVariants,
    experiment.rangeStart,
    experiment.rangeEnd,
    experiment.unallocated,
    observed,
  );

  const alerts: ReportAlert[] = [];
  if (srm.breached) {
    alerts.push({
      type: "srm_breached",
      text: "分流比例与期望不符",
    });
  }
  for (const guardrail of guardrails) {
    if (!guardrail.breached) continue;
    alerts.push({
      type: "guardrail_breached",
      text: `护栏指标 ${guardrail.name} 在变体 ${guardrail.variant_key} 显著恶化`,
      metric_id: guardrail.metric_id,
      variant_key: guardrail.variant_key,
    });
  }

  const primaryMetric = metrics.find((metric) => metric.isPrimary) ?? null;
  const controlPrimary = primaryMetric
    ? controlValues.get(primaryMetric.metricId) ?? null
    : null;
  const primarySignals = primaryMetric
    ? variantRows
        .filter((variant) => !variant.isControl)
        .map((variant) => {
          const own = valuesByVariant.get(variant.key)?.get(primaryMetric.metricId);
          const control = controlPrimary;
          const p = significanceFor(
            primaryMetric.aggregation,
            control?.value ?? null,
            control?.denominator ?? 0,
            own?.value ?? null,
            own?.denominator ?? 0,
          );
          return {
            key: variant.key,
            value: own?.value ?? null,
            p,
            direction: primaryMetric.direction,
            upliftRel: uplift(own?.value ?? null, control?.value ?? null).rel,
          };
        })
    : [];

  const guardrailBreaches = [
    ...new Set(
      guardrails
        .filter((guardrail) => guardrail.breached)
        .map((guardrail) => guardrail.name),
    ),
  ].map((name) => ({ name }));

  const suggestedConclusion = suggestConclusion({
    srmBreached: srm.breached,
    guardrailBreaches,
    primary: {
      controlValue: controlPrimary?.value ?? null,
      variants: primarySignals,
    },
  });

  return {
    experiment_id: experiment.id,
    status: experiment.status,
    config_version: versionRows[0]?.version ?? 0,
    day_range: {
      start: rangeRows[0]?.start ?? null,
      end: rangeRows[0]?.end ?? null,
    },
    primary_metric_id: primaryMetric?.metricId ?? null,
    variants: reportVariants,
    srm,
    guardrails,
    alerts,
    suggested_conclusion: suggestedConclusion,
    computed_at: new Date().toISOString(),
  };
}

/**
 * Recompute and persist the experiment's snapshot. v1 keeps only the latest
 * snapshot (the list badge and manual refresh share one row); the delete and
 * insert are one D1 batch so a failed write cannot leave the experiment
 * snapshotless.
 */
export async function refreshReportSnapshot(
  db: DrizzleDb,
  experimentId: string,
): Promise<ReportPayload> {
  const payload = await computeReport(db, experimentId);

  await db.batch([
    db.delete(reportSnapshots).where(eq(reportSnapshots.experimentId, experimentId)),
    db.insert(reportSnapshots).values({
      id: crypto.randomUUID(),
      experimentId,
      computedAt: new Date(payload.computed_at),
      payload,
      alerts: payload.alerts,
    }),
  ]);

  return payload;
}
