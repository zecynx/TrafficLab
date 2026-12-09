import { and, desc, eq, gte, inArray, lte, ne, sql, type SQL } from "drizzle-orm";
import type { Database } from "../db/database";
import {
  dimensionSets,
  experimentMetrics,
  experiments,
  metricDefinitions,
  rollupFacts,
  variants,
  type MetricAggregation,
  type MetricDirection,
} from "../db/schema";
import {
  ALL_DIMENSION_SET_ID,
  UNKNOWN_DIMENSION_VALUE,
  type ActiveDimension,
} from "../dimensions";
import { uplift } from "../stats/uplift";
import { computeSrm, type SrmResult, type SrmVariant } from "./analyze";
import {
  ReportTargetNotFoundError,
  selectCanonicalExposureMetric,
  type LoadedMetric,
} from "./compute";
import { metricValue } from "./data";
import {
  compareMetric,
  EMPTY_METRIC_SAMPLE,
  type MetricSample,
} from "./metrics";

/**
 * Per-dimension-value measurement for an experiment.
 *
 * Phase 1 (`R6`) reads additive `rollup_facts`, never the `rollups` report of
 * record. Each slice value is computed independently: its own metric samples,
 * its own SRM test and its own sample-size gate. `n` is therefore
 * exposure-observation-based: the canonical exposure metric's
 * `exposure_count`, not a count of distinct units.
 *
 * `__all__` facts are the reserved overall aggregate and are never a slice
 * value; they only contribute to `backfill_facts_excluded`.
 */

export type SliceDimension = ActiveDimension;

export interface SliceMetricComparison {
  metric_id: string;
  name: string;
  aggregation: MetricAggregation;
  direction: MetricDirection;
  is_primary: boolean;
  is_guardrail: boolean;
  control_value: number | null;
  variant_value: number | null;
  uplift_abs: number | null;
  uplift_rel: number | null;
  p_value: number | null;
  ci_low: number | null;
  ci_high: number | null;
  significant: boolean;
}

export interface SliceVariantResult {
  variant_key: string;
  is_control: boolean;
  n: number;
  metrics: SliceMetricComparison[];
}

export type SliceStatus = "ok" | "insufficient_data" | "srm_breached";

export interface SliceValueResult {
  value: string;
  n: number;
  variants: SliceVariantResult[];
  srm: SrmResult;
  status: SliceStatus;
  insufficient_reasons: string[];
}

export interface SliceDataQuality {
  dimension: SliceDimension;
  /** Sum of `event_count` over this experiment's dimension facts. */
  total_events: number;
  unknown_events: number;
  missing_dimension_rate: number | null;
  coverage: { status: "unknown"; reason: "context_sampling_not_configured" };
  /** `__all__` facts that came from a non-ingest (backfill) source. */
  backfill_facts_excluded: number;
}

export interface SliceReport {
  experiment_id: string;
  dimension: SliceDimension;
  day_range: { start: string | null; end: string | null };
  values: SliceValueResult[];
  data_quality: SliceDataQuality;
  computed_at: string;
}

export interface SliceOptions {
  metricIds?: string[];
  dayStart?: string;
  dayEnd?: string;
  includeUnknown?: boolean; // default true
  limit?: number; // default 50, max 100
}

/** Dimension key → canonical `dimension_sets` column. */
const DIMENSION_COLUMNS = {
  device: dimensionSets.device,
  market: dimensionSets.market,
  category_l1: dimensionSets.categoryL1,
  intent_type: dimensionSets.intentType,
} as const;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const SMALL_SAMPLE_THRESHOLD = 30;

interface SliceFactSum {
  numerator: number;
  denominator: number;
  sumSquares: number;
  eventCount: number;
  exposureCount: number;
  triggeredCount: number;
}

const EMPTY_FACT_SUM: SliceFactSum = {
  numerator: 0,
  denominator: 0,
  sumSquares: 0,
  eventCount: 0,
  exposureCount: 0,
  triggeredCount: 0,
};

/** Variant sub-interval length clamped to the experiment range; never negative. */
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

function isSignificant(p: number | null): boolean {
  return p !== null && Number.isFinite(p) && p < 0.05;
}

function toMetricSample(
  aggregation: MetricAggregation,
  sum: SliceFactSum,
): MetricSample {
  return {
    numerator: sum.numerator,
    denominator: sum.denominator,
    sumSquares: sum.sumSquares,
    // Slice facts are always post-M4 additive accumulators; there are no legacy
    // slice rows to exclude.
    legacyRows: 0,
    value: metricValue(aggregation, sum.numerator, sum.denominator),
  };
}

function clampLimit(limit: number | undefined): number {
  const requested = limit ?? DEFAULT_LIMIT;
  // `NaN` is unusable and falls back to the default; ±Infinity is a valid
  // "unbounded" request, so it clamps to the maximum instead.
  if (Number.isNaN(requested)) return DEFAULT_LIMIT;
  if (!Number.isFinite(requested)) return MAX_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(requested)));
}

function statusFor(
  totalN: number,
  variantNs: number[],
  srm: SrmResult,
  hasPrimaryMetric: boolean,
): { status: SliceStatus; reasons: string[] } {
  const reasons: string[] = [];
  if (srm.breached) reasons.push("srm_breached");

  const noData = totalN === 0;
  if (noData) reasons.push("no_data");

  const smallSample =
    !noData &&
    (totalN < 2 ||
      variantNs.some((n) => n < SMALL_SAMPLE_THRESHOLD));
  if (smallSample) reasons.push("small_sample");

  if (!hasPrimaryMetric) reasons.push("no_primary_metric");

  if (srm.breached) {
    return { status: "srm_breached", reasons };
  }
  if (
    totalN < 2 ||
    variantNs.some((n) => n < SMALL_SAMPLE_THRESHOLD) ||
    !hasPrimaryMetric
  ) {
    return { status: "insufficient_data", reasons };
  }
  return { status: "ok", reasons };
}

/**
 * Compute per-value slice results for one experiment and active dimension.
 *
 * Attached metrics define the metric columns; `options.metricIds` narrows them
 * (unknown ids are ignored). The canonical exposure metric used for `n` and SRM
 * is always selected from all attached metrics, exactly like `computeReport`,
 * so narrowing the reported metrics never changes sample size.
 */
export async function computeSlices(
  db: Database,
  experimentId: string,
  dimension: SliceDimension,
  options: SliceOptions = {},
): Promise<SliceReport> {
  const [experiment] = await db
    .select()
    .from(experiments)
    .where(eq(experiments.id, experimentId))
    .limit(1);
  if (experiment === undefined) {
    throw new ReportTargetNotFoundError(experimentId);
  }

  const [variantRows, metricRows] = await Promise.all([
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
        createdAt: experimentMetrics.createdAt,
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
  ]);

  const attachedMetrics: LoadedMetric[] = metricRows.map((row) => ({
    metricId: row.metricId,
    name: row.name,
    aggregation: row.aggregation,
    direction: row.direction,
    isGuardrail: row.isGuardrail,
    isPrimary: row.isPrimary,
    denominatorEvent: row.denominatorEvent,
    createdAt: row.createdAt,
  }));

  // `n`/SRM mirror the overall report: one canonical exposure metric over all
  // attachments, independent of the optional metric-id narrowing.
  const canonicalExposure = selectCanonicalExposureMetric(attachedMetrics);
  const primaryMetric =
    attachedMetrics.find((metric) => metric.isPrimary) ?? null;

  const requestedIds =
    options.metricIds === undefined ? null : new Set(options.metricIds);
  const reportedMetrics =
    requestedIds === null
      ? attachedMetrics
      : attachedMetrics.filter((metric) => requestedIds.has(metric.metricId));

  const dimensionColumn = DIMENSION_COLUMNS[dimension];
  const dayRange: SQL[] = [];
  if (options.dayStart !== undefined) {
    dayRange.push(gte(rollupFacts.day, options.dayStart));
  }
  if (options.dayEnd !== undefined) {
    dayRange.push(lte(rollupFacts.day, options.dayEnd));
  }

  // Dimension facts only: the reserved `__all__` aggregate is never a slice.
  const scope: SQL[] = [
    eq(rollupFacts.experimentId, experimentId),
    ne(dimensionSets.id, ALL_DIMENSION_SET_ID),
    ...dayRange,
  ];

  // Fetch the canonical exposure metric even when the caller narrowed the
  // reported metrics, so `n` stays observable.
  const queryMetricIds = Array.from(
    new Set([
      ...reportedMetrics.map((metric) => metric.metricId),
      ...(canonicalExposure === undefined ? [] : [canonicalExposure.metricId]),
    ]),
  );

  const [factRows, qualityRows, backfillRows] = await Promise.all([
    queryMetricIds.length === 0
      ? Promise.resolve([])
      : db
          .select({
            value: dimensionColumn,
            variantKey: rollupFacts.variantKey,
            metricId: rollupFacts.metricId,
            numerator: sql<number>`sum(${rollupFacts.numerator})`,
            denominator: sql<number>`sum(${rollupFacts.denominator})`,
            sumSquares: sql<number>`sum(${rollupFacts.sumSquares})`,
            eventCount: sql<number>`sum(${rollupFacts.eventCount})`,
            exposureCount: sql<number>`sum(${rollupFacts.exposureCount})`,
            triggeredCount: sql<number>`sum(${rollupFacts.triggeredCount})`,
          })
          .from(rollupFacts)
          .innerJoin(
            dimensionSets,
            eq(rollupFacts.dimensionSetId, dimensionSets.id),
          )
          .where(and(...scope, inArray(rollupFacts.metricId, queryMetricIds)))
          .groupBy(
            dimensionColumn,
            rollupFacts.variantKey,
            rollupFacts.metricId,
          ),
    db
      .select({
        totalEvents: sql<number>`coalesce(sum(${rollupFacts.eventCount}), 0)`,
        unknownEvents: sql<number>`coalesce(sum(
          CASE WHEN ${dimensionColumn} = ${UNKNOWN_DIMENSION_VALUE}
            THEN ${rollupFacts.eventCount}
            ELSE 0
          END
        ), 0)`,
        start: sql<string | null>`min(${rollupFacts.day})`,
        end: sql<string | null>`max(${rollupFacts.day})`,
      })
      .from(rollupFacts)
      .innerJoin(dimensionSets, eq(rollupFacts.dimensionSetId, dimensionSets.id))
      .where(and(...scope)),
    db
      .select({ count: sql<number>`count(*)` })
      .from(rollupFacts)
      .where(
        and(
          eq(rollupFacts.experimentId, experimentId),
          eq(rollupFacts.dimensionSetId, ALL_DIMENSION_SET_ID),
          ne(rollupFacts.source, "ingest"),
        ),
      ),
  ]);

  const reportedIds = new Set(reportedMetrics.map((metric) => metric.metricId));

  // value → variantKey → metricId → additive sums.
  const sumsByValue = new Map<
    string,
    Map<string, Map<string, SliceFactSum>>
  >();
  // value → variantKey → canonical exposure observations.
  const exposureByValue = new Map<string, Map<string, number>>();

  for (const row of factRows) {
    const value = row.value;
    if (canonicalExposure !== undefined && row.metricId === canonicalExposure.metricId) {
      let byVariant = exposureByValue.get(value);
      if (byVariant === undefined) {
        byVariant = new Map();
        exposureByValue.set(value, byVariant);
      }
      byVariant.set(
        row.variantKey,
        (byVariant.get(row.variantKey) ?? 0) + Number(row.exposureCount ?? 0),
      );
    }

    if (!reportedIds.has(row.metricId)) continue;

    let byVariant = sumsByValue.get(value);
    if (byVariant === undefined) {
      byVariant = new Map();
      sumsByValue.set(value, byVariant);
    }
    let byMetric = byVariant.get(row.variantKey);
    if (byMetric === undefined) {
      byMetric = new Map();
      byVariant.set(row.variantKey, byMetric);
    }
    byMetric.set(row.metricId, {
      numerator: Number(row.numerator ?? 0),
      denominator: Number(row.denominator ?? 0),
      sumSquares: Number(row.sumSquares ?? 0),
      eventCount: Number(row.eventCount ?? 0),
      exposureCount: Number(row.exposureCount ?? 0),
      triggeredCount: Number(row.triggeredCount ?? 0),
    });
  }

  const controlVariant =
    variantRows.find((variant) => variant.isControl) ?? null;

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

  const sampleFor = (
    value: string,
    variantKey: string,
    metric: LoadedMetric,
  ): MetricSample => {
    const sum =
      sumsByValue.get(value)?.get(variantKey)?.get(metric.metricId) ??
      EMPTY_FACT_SUM;
    return toMetricSample(metric.aggregation, sum);
  };

  const buildValue = (value: string): SliceValueResult => {
    const exposure = exposureByValue.get(value);

    const variantNs = variantRows.map(
      (variant) =>
        canonicalExposure === undefined
          ? 0
          : exposure?.get(variant.key) ?? 0,
    );
    const totalN = variantNs.reduce((sum, n) => sum + n, 0);

    const observed = new Map<string, number>();
    for (const variant of srmVariants) {
      observed.set(variant.key, exposure?.get(variant.key) ?? 0);
    }
    // Per-slice SRM: same variant shape/ordering and experiment range as the
    // overall report, but observed counts from this value only.
    const srm = computeSrm(
      srmVariants,
      experiment.rangeStart,
      experiment.rangeEnd,
      experiment.unallocated,
      observed,
    );

    const { status, reasons } = statusFor(
      totalN,
      variantNs,
      srm,
      primaryMetric !== null,
    );

    const sliceVariants: SliceVariantResult[] = variantRows.map(
      (variant, index) => ({
        variant_key: variant.key,
        is_control: variant.isControl,
        n: variantNs[index]!,
        metrics: reportedMetrics.map((metric) => {
          const own = sampleFor(value, variant.key, metric);
          if (variant.isControl) {
            // A control arm compared with itself has no meaningful p-value,
            // interval, or uplift. Keep its own value on both sides instead of
            // fabricating a self-comparison.
            return {
              metric_id: metric.metricId,
              name: metric.name,
              aggregation: metric.aggregation,
              direction: metric.direction,
              is_primary: metric.isPrimary,
              is_guardrail: metric.isGuardrail,
              control_value: own.value,
              variant_value: own.value,
              uplift_abs: null,
              uplift_rel: null,
              p_value: null,
              ci_low: null,
              ci_high: null,
              significant: false,
            };
          }

          const control =
            controlVariant === null
              ? EMPTY_METRIC_SAMPLE
              : sampleFor(value, controlVariant.key, metric);
          const delta = uplift(own.value, control.value);
          const comparison = compareMetric(
            metric.aggregation,
            control,
            own,
          );
          return {
            metric_id: metric.metricId,
            name: metric.name,
            aggregation: metric.aggregation,
            direction: metric.direction,
            is_primary: metric.isPrimary,
            is_guardrail: metric.isGuardrail,
            control_value: control.value,
            variant_value: own.value,
            uplift_abs: delta.abs,
            uplift_rel: delta.rel,
            p_value: comparison.pValue,
            ci_low: comparison.ciLow,
            ci_high: comparison.ciHigh,
            // Raw p/CI stay visible for transparency even when the slice is
            // gated; only a healthy slice may report significance.
            significant: status === "ok" && isSignificant(comparison.pValue),
          };
        }),
      }),
    );

    return {
      value,
      n: totalN,
      variants: sliceVariants,
      srm,
      status,
      insufficient_reasons: reasons,
    };
  };

  const includeUnknown = options.includeUnknown ?? true;
  const limit = clampLimit(options.limit);

  // A value may have canonical exposure facts but no facts for the requested
  // metric(s) when `metricIds` narrows the reported set. Candidate values are
  // therefore the union of both maps so such a slice still appears with its
  // observable n and empty comparisons.
  const candidateValueSet = new Set([
    ...sumsByValue.keys(),
    ...exposureByValue.keys(),
  ]);

  // Total n per value is needed for deterministic ordering.
  const nByValue = new Map<string, number>();
  for (const value of candidateValueSet) {
    const exposure = exposureByValue.get(value);
    let total = 0;
    if (canonicalExposure !== undefined && exposure !== undefined) {
      for (const variant of variantRows) {
        total += exposure.get(variant.key) ?? 0;
      }
    }
    nByValue.set(value, total);
  }

  const candidateValues = [...candidateValueSet].filter(
    (value) => includeUnknown || value !== UNKNOWN_DIMENSION_VALUE,
  );
  candidateValues.sort((a, b) => {
    const aN = nByValue.get(a) ?? 0;
    const bN = nByValue.get(b) ?? 0;
    if (aN !== bN) return bN - aN;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const limitedValues = candidateValues
    .slice(0, limit)
    .map((value) => buildValue(value));

  // Unknown is included by default even when it falls outside the top limit.
  if (
    includeUnknown &&
    candidateValueSet.has(UNKNOWN_DIMENSION_VALUE) &&
    !limitedValues.some((row) => row.value === UNKNOWN_DIMENSION_VALUE)
  ) {
    limitedValues.push(buildValue(UNKNOWN_DIMENSION_VALUE));
  }

  const quality = qualityRows[0];
  const totalEvents = Number(quality?.totalEvents ?? 0);
  const unknownEvents = Number(quality?.unknownEvents ?? 0);

  return {
    experiment_id: experiment.id,
    dimension,
    day_range: {
      start: quality?.start ?? null,
      end: quality?.end ?? null,
    },
    values: limitedValues,
    data_quality: {
      dimension,
      total_events: totalEvents,
      unknown_events: unknownEvents,
      missing_dimension_rate:
        totalEvents === 0 ? null : unknownEvents / totalEvents,
      coverage: {
        status: "unknown",
        reason: "context_sampling_not_configured",
      },
      backfill_facts_excluded: Number(backfillRows[0]?.count ?? 0),
    },
    computed_at: new Date().toISOString(),
  };
}
