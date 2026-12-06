import { desc, eq, sql } from "drizzle-orm";
import type { DrizzleDb } from "../db/client";
import {
  configVersions,
  experimentLinks,
  experimentMetrics,
  experiments,
  metricDefinitions,
  qjRounds,
  reportSnapshots,
  rollups,
  variants,
  type ExperimentStatus,
  type MetricAggregation,
  type MetricDirection,
  type QjRoundStatus,
} from "../db/schema";
import { poissonRateTest, welchTTest, zTestTwoProps } from "../stats/tests";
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

/** One QueryJudge round as surfaced in the report. */
export interface ReportQjVariant {
  variant_key: string;
  round_status: QjRoundStatus;
  ndcg: { "10": number | null };
  error: string | null;
}

/**
 * QueryJudge block. `batch` names the latest launch batch when at least one
 * tracking row exists; it is omitted (not null) when the link is enabled but
 * nothing has been launched yet.
 */
export interface ReportQjSection {
  enabled: boolean;
  batch?: number;
  variants: ReportQjVariant[];
}

/**
 * CaseLoop block. Pinned contract degradation (spike B): CaseLoop cases carry
 * no variant tag, so even an enabled link returns `enabled: false` with the
 * reason the UI renders instead of fabricating per-variant bad-case compares.
 */
export interface ReportSbSection {
  enabled: false;
  reason: "caseloop_pending_variant_tag";
}

/** The two optional sister-link blocks attached by `report.get`. */
export interface ReportLinkSections {
  qj: ReportQjSection | null;
  sb: ReportSbSection | null;
}

/** Raised when the target experiment id does not exist. */
export class ReportTargetNotFoundError extends Error {
  constructor(experimentId: string) {
    super(`experiment not found: ${experimentId}`);
    this.name = "ReportTargetNotFoundError";
  }
}

/**
 * Raised when refresh is asked to snapshot an experiment with no attached
 * metrics. `report.get` rejects that case as `400 no_metrics`; the refresh
 * paths skip it instead of persisting an empty report.
 */
export class ReportNoMetricsError extends Error {
  constructor(experimentId: string) {
    super(`experiment has no attached metrics: ${experimentId}`);
    this.name = "ReportNoMetricsError";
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
  createdAt: Date;
}

interface MetricAccumulator {
  numerator: number;
  denominator: number;
  /** Sum of squared values; only populated for `mean` metrics. */
  sumSquares: number;
  /** Pre-M4 rows for this arm (see `VariantMetricSum.legacyRows`). */
  legacyRows: number;
  value: number | null;
}

const EMPTY_ACCUMULATOR: MetricAccumulator = {
  numerator: 0,
  denominator: 0,
  sumSquares: 0,
  legacyRows: 0,
  value: null,
};

/**
 * Unbiased sample variance of a mean metric from the additive accumulators:
 * `s² = (Σx² - n·mean²) / (n - 1)`.
 *
 * Dividing by `n - 1` (Bessel's correction) is required for Welch's t: the
 * population second moment `Σx²/n - mean²` underestimates the sample variance
 * by a factor of `(n - 1)/n`, which deflates p-values for small arms.
 *
 * Floating-point cancellation can make a constant series' variance a tiny
 * negative number; it is clamped to 0 so it is treated as untestable instead
 * of yielding an imaginary standard deviation. A missing/legacy
 * `sum_squares` (0 while the mean is non-zero) also clamps to 0 → untestable,
 * never a fabricated variance. Fewer than two value rows cannot estimate a
 * sample variance at all, so they also report 0.
 */
function meanVariance(sample: MetricAccumulator): number {
  if (sample.value === null || sample.denominator < 2) return 0;
  const n = sample.denominator;
  const sumSquaredDeviations = sample.sumSquares - n * sample.value * sample.value;
  return Math.max(0, sumSquaredDeviations / (n - 1));
}

/**
 * Two-sided p-value against the control arm. rate/count are proportions and
 * use the pooled z test; mean metrics use Welch's t on the per-variant
 * variance reconstructed from `sum_squares`.
 *
 * Mean metrics are untestable (null) when either arm has fewer than two value
 * rows, a non-positive variance, or any pre-M4 `sum_squares` row. Mixed
 * legacy/new rows must not be summed: the legacy rows contribute 0 to Σx², so
 * treating the total as a real variance would understate it and fabricate
 * significance. This mirrors the degenerate-input semantics used elsewhere in
 * the report layer instead of inventing a statistic.
 */
function significanceFor(
  aggregation: MetricAggregation,
  control: MetricAccumulator,
  variant: MetricAccumulator,
): number | null {
  if (control.value === null || variant.value === null) return null;
  if (!(control.denominator > 0) || !(variant.denominator > 0)) return null;

  if (aggregation === "mean") {
    if (control.denominator < 2 || variant.denominator < 2) return null;
    if (control.legacyRows > 0 || variant.legacyRows > 0) return null;
    const controlVariance = meanVariance(control);
    const variantVariance = meanVariance(variant);
    if (!(controlVariance > 0) || !(variantVariance > 0)) return null;

    const result = welchTTest(
      variant.value,
      Math.sqrt(variantVariance),
      variant.denominator,
      control.value,
      Math.sqrt(controlVariance),
      control.denominator,
    );
    return Number.isFinite(result.p) ? result.p : null;
  }

  if (aggregation === "count") {
    // Count metrics are rates (count / exposure) and routinely exceed 1, so the
    // proportion z test is invalid; compare them as Poisson rates instead.
    const result = poissonRateTest(
      control.value,
      control.denominator,
      variant.value,
      variant.denominator,
    );
    return Number.isFinite(result.p) ? result.p : null;
  }

  // `rate` is a proportion. A value outside [0, 1] means the rollup is not a
  // proportion at all (or the exposure denominator is wrong), and a pooled SE
  // of zero (only possible at 0% or 100%) cannot support a z statistic: both
  // are untestable rather than p = 1.
  if (control.value > 1 || variant.value > 1) return null;
  if (control.value < 0 || variant.value < 0) return null;
  const pooled =
    (control.value * control.denominator + variant.value * variant.denominator) /
    (control.denominator + variant.denominator);
  const standardError = Math.sqrt(
    pooled * (1 - pooled) * (1 / control.denominator + 1 / variant.denominator),
  );
  if (!(standardError > 0) || !Number.isFinite(standardError)) return null;

  const result = zTestTwoProps(
    control.value,
    control.denominator,
    variant.value,
    variant.denominator,
  );
  return Number.isFinite(result.p) ? result.p : null;
}

function isSignificant(p: number | null): boolean {
  return p !== null && Number.isFinite(p) && p < 0.05;
}

/**
 * A rate/count metric counts as SRM exposure when it uses the default
 * `exposure` denominator. The metric API lets a caller set that explicitly
 * (`denominator_event: "exposure"`), which the consumer treats exactly like the
 * omitted (`null`) form, so both must contribute to the observed counts.
 */
export function isExposureDenominator(
  denominatorEvent: string | null,
): boolean {
  return denominatorEvent === null || denominatorEvent === "exposure";
}

/**
 * A metric qualifies as an SRM exposure source only when it counts
 * rate/count events against the default `exposure` denominator. Multiple such
 * metrics may be attached to one experiment, but they all observe the same
 * underlying exposure count, so exactly one is chosen as the canonical source
 * (see `selectCanonicalExposureMetric`).
 */
function isExposureMetric(metric: LoadedMetric): boolean {
  return (
    (metric.aggregation === "rate" || metric.aggregation === "count") &&
    isExposureDenominator(metric.denominatorEvent)
  );
}

/**
 * SRM must count each unit of exposure once. An experiment can carry several
 * exposure rate/count metrics (e.g. a primary plus a guardrail), and summing
 * their denominators would multiply the observed arms by the attachment count,
 * inflating the chi-square and making SRM sensitivity depend on how many
 * metrics happen to be attached. Instead pick a single canonical source: the
 * earliest-attached exposure metric, with `metric_id` as a deterministic
 * tiebreak when `created_at` ties. No exposure metric → undefined, which yields
 * `available: false` downstream (unchanged).
 */
function selectCanonicalExposureMetric(
  metrics: LoadedMetric[],
): LoadedMetric | undefined {
  let canonical: LoadedMetric | undefined;
  for (const metric of metrics) {
    if (!isExposureMetric(metric)) continue;
    if (
      canonical === undefined ||
      metric.createdAt.getTime() < canonical.createdAt.getTime() ||
      (metric.createdAt.getTime() === canonical.createdAt.getTime() &&
        metric.metricId < canonical.metricId)
    ) {
      canonical = metric;
    }
  }
  return canonical;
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

/** NDCG@10 from a persisted QJ metrics envelope, or null when absent/invalid. */
function ndcgAt10(metrics: Record<string, unknown> | null): number | null {
  if (metrics === null) return null;
  const overall = metrics.overall;
  if (overall === null || typeof overall !== "object") return null;
  const ndcg = (overall as Record<string, unknown>).ndcg;
  if (ndcg === null || typeof ndcg !== "object") return null;
  const value = (ndcg as Record<string, unknown>)["10"];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Load the sister-link blocks attached by `report.get`. They are deliberately
 * separate from `ReportPayload` (and therefore absent from snapshots): round
 * status is live and changes independently of the stats snapshot.
 *
 * - qj: null when there is no link row or QJ is disabled; otherwise the rows of
 *   the latest batch (max `batch`) ordered by variant key. Enabled with no
 *   tracking rows → `{ enabled: true, variants: [] }`, with no `batch`.
 * - sb: null when disabled; otherwise the pinned CaseLoop contract degradation
 *   (spike B: cases carry no variant tag yet), independent of `sbEnabled`.
 */
export async function loadReportLinks(
  db: DrizzleDb,
  experimentId: string,
): Promise<ReportLinkSections> {
  const [link] = await db
    .select({
      qjEnabled: experimentLinks.qjEnabled,
      sbEnabled: experimentLinks.sbEnabled,
    })
    .from(experimentLinks)
    .where(eq(experimentLinks.experimentId, experimentId))
    .limit(1);

  if (link === undefined) {
    return { qj: null, sb: null };
  }

  let qj: ReportQjSection | null = null;
  if (link.qjEnabled) {
    const rounds = await db
      .select({
        variantKey: qjRounds.variantKey,
        batch: qjRounds.batch,
        status: qjRounds.status,
        metrics: qjRounds.metrics,
        error: qjRounds.error,
      })
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId))
      .orderBy(qjRounds.variantKey);

    let latestBatch: number | undefined;
    for (const round of rounds) {
      if (latestBatch === undefined || round.batch > latestBatch) {
        latestBatch = round.batch;
      }
    }

    qj = {
      enabled: true,
      ...(latestBatch === undefined ? {} : { batch: latestBatch }),
      variants: rounds
        .filter((round) => round.batch === latestBatch)
        .map((round) => ({
          variant_key: round.variantKey,
          round_status: round.status,
          ndcg: { "10": ndcgAt10(round.metrics) },
          error: round.error,
        })),
    };
  }

  return {
    qj,
    // Pinned degradation: an enabled CaseLoop link is not comparable until
    // cases expose a variant tag, so never fabricate per-variant semantics.
    sb: link.sbEnabled
      ? { enabled: false, reason: "caseloop_pending_variant_tag" }
      : null,
  };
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
    createdAt: row.createdAt,
  }));

  // variantKey → metricId → accumulated numerator/denominator/value.
  const valuesByVariant = new Map<string, Map<string, MetricAccumulator>>();
  for (const variant of variantRows) {
    const byMetric = new Map<string, MetricAccumulator>();
    for (const metric of metrics) {
      const sum = sums.get(variant.key)?.get(metric.metricId) ?? {
        numerator: 0,
        denominator: 0,
        sumSquares: 0,
        legacyRows: 0,
      };
      byMetric.set(metric.metricId, {
        numerator: sum.numerator,
        denominator: sum.denominator,
        sumSquares: sum.sumSquares,
        legacyRows: sum.legacyRows,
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
      const own = valuesByVariant.get(variant.key)?.get(metric.metricId) ?? EMPTY_ACCUMULATOR;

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

      const control = controlValues.get(metric.metricId) ?? EMPTY_ACCUMULATOR;
      const delta = uplift(own.value, control.value);
      const p = significanceFor(metric.aggregation, control, own);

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
    const control = controlValues.get(metric.metricId) ?? EMPTY_ACCUMULATOR;

    for (const variant of variantRows) {
      if (variant.isControl) continue;
      const own = valuesByVariant.get(variant.key)?.get(metric.metricId) ?? EMPTY_ACCUMULATOR;
      const p = significanceFor(metric.aggregation, control, own);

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

  // SRM observation is the exposure denominator count of a single canonical
  // exposure metric. Summing every attached exposure metric would multiply the
  // per-arm count by the number of attachments (and inflate chi-square), so the
  // earliest-attached exposure metric is used as the one true observed source.
  const canonicalExposure = selectCanonicalExposureMetric(metrics);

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
    const count =
      canonicalExposure === undefined
        ? 0
        : sums.get(variant.key)?.get(canonicalExposure.metricId)?.denominator ?? 0;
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
          const own =
            valuesByVariant.get(variant.key)?.get(primaryMetric.metricId) ??
            EMPTY_ACCUMULATOR;
          const control = controlPrimary ?? EMPTY_ACCUMULATOR;
          const p = significanceFor(primaryMetric.aggregation, control, own);
          return {
            key: variant.key,
            value: own.value,
            p,
            direction: primaryMetric.direction,
            upliftRel: uplift(own.value, control.value).rel,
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
 * snapshot per experiment: the unique `experiment_id` index plus
 * `ON CONFLICT DO UPDATE` guarantees "one snapshot per experiment" even if two
 * refreshes race. An experiment with no attached metrics is skipped (raised as
 * `ReportNoMetricsError`) rather than persisted as an empty report, matching
 * `report.get`'s `no_metrics` semantics.
 */
export async function refreshReportSnapshot(
  db: DrizzleDb,
  experimentId: string,
): Promise<ReportPayload> {
  const [attached] = await db
    .select({ id: experimentMetrics.id })
    .from(experimentMetrics)
    .where(eq(experimentMetrics.experimentId, experimentId))
    .limit(1);
  if (attached === undefined) {
    const [experiment] = await db
      .select({ id: experiments.id })
      .from(experiments)
      .where(eq(experiments.id, experimentId))
      .limit(1);
    if (experiment === undefined) {
      throw new ReportTargetNotFoundError(experimentId);
    }
    throw new ReportNoMetricsError(experimentId);
  }

  const payload = await computeReport(db, experimentId);

  await db
    .insert(reportSnapshots)
    .values({
      id: crypto.randomUUID(),
      experimentId,
      computedAt: new Date(payload.computed_at),
      payload,
      alerts: payload.alerts,
    })
    .onConflictDoUpdate({
      target: reportSnapshots.experimentId,
      set: {
        payload: sql`excluded.payload`,
        alerts: sql`excluded.alerts`,
        computedAt: sql`excluded.computed_at`,
      },
    });

  return payload;
}
