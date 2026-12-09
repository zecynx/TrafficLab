import type { MetricAggregation } from "../db/schema";
import { poissonRateTest, welchTTest, zTestTwoProps } from "../stats/tests";

/**
 * Per-variant, per-metric accumulators used by the report layer. `value` is the
 * aggregate for the metric's aggregation (a rate for `rate`/`count`, a mean for
 * `mean`), already derived by `metricValue`.
 */
export interface MetricSample {
  numerator: number;
  denominator: number;
  /** Sum of squared values; only populated for `mean` metrics. */
  sumSquares: number;
  /** Pre-M4 rows for this arm (see `VariantMetricSum.legacyRows`). */
  legacyRows: number;
  value: number | null;
}

export const EMPTY_METRIC_SAMPLE: MetricSample = {
  numerator: 0,
  denominator: 0,
  sumSquares: 0,
  legacyRows: 0,
  value: null,
};

/** Result of comparing one metric's variant arm against the control arm. */
export interface MetricComparison {
  /** Two-sided p-value, or null when the inputs are untestable. */
  pValue: number | null;
  /** 95% normal-approximation CI for `variant - control`, or null. */
  ciLow: number | null;
  ciHigh: number | null;
  /** Unpooled standard error backing the CI, or null when no CI exists. */
  standardError: number | null;
  /** True exactly when `pValue` is available. */
  testable: boolean;
}

/** Two-sided 95% normal critical value. */
const Z_95 = 1.959963984540054;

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
export function meanVariance(sample: MetricSample): number {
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
function pValueFor(
  aggregation: MetricAggregation,
  control: MetricSample,
  variant: MetricSample,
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

/** A CI with the unpooled SE that produced it. */
interface ConfidenceInterval {
  ciLow: number;
  ciHigh: number;
  standardError: number;
}

function noInterval(): null {
  return null;
}

/**
 * 95% normal-approximation confidence interval for `variant - control`.
 *
 * This is additive to the p-value: it uses the unpooled standard error (the
 * p-value uses the pooled SE for rates), so a testable p-value can still come
 * with no interval when the CI's own preconditions fail. Values outside
 * `[0, 1]` never produce a rate interval; mean metrics require two value rows,
 * a positive variance, and no legacy rows on both arms.
 */
function confidenceInterval(
  aggregation: MetricAggregation,
  control: MetricSample,
  variant: MetricSample,
): ConfidenceInterval | null {
  // Callers only reach here when both values are non-null and both
  // denominators are positive (the p-value preconditions).
  if (control.value === null || variant.value === null) return noInterval();
  if (!(control.denominator > 0) || !(variant.denominator > 0)) {
    return noInterval();
  }

  let standardError: number;
  if (aggregation === "mean") {
    if (control.denominator < 2 || variant.denominator < 2) return noInterval();
    if (control.legacyRows > 0 || variant.legacyRows > 0) return noInterval();
    const controlVariance = meanVariance(control);
    const variantVariance = meanVariance(variant);
    if (!(controlVariance > 0) || !(variantVariance > 0)) return noInterval();
    standardError = Math.sqrt(
      controlVariance / control.denominator + variantVariance / variant.denominator,
    );
  } else if (aggregation === "count") {
    standardError = Math.sqrt(
      control.value / control.denominator + variant.value / variant.denominator,
    );
  } else {
    // rate: a proportion in [0, 1] with the usual unpooled variance.
    if (control.value > 1 || variant.value > 1) return noInterval();
    if (control.value < 0 || variant.value < 0) return noInterval();
    standardError = Math.sqrt(
      (control.value * (1 - control.value)) / control.denominator +
        (variant.value * (1 - variant.value)) / variant.denominator,
    );
  }

  // A non-finite or zero unpooled SE cannot support an interval. The zero case
  // (e.g. identical zero-event count rates, or 0%/100% rates) previously
  // produced a misleading zero-width CI, so treat it as untestable instead.
  if (!Number.isFinite(standardError) || standardError <= 0) return noInterval();
  const difference = variant.value - control.value;
  const ciLow = difference - Z_95 * standardError;
  const ciHigh = difference + Z_95 * standardError;
  if (!Number.isFinite(ciLow) || !Number.isFinite(ciHigh)) return noInterval();
  return { ciLow, ciHigh, standardError };
}

/**
 * Compare a variant arm against the control arm.
 *
 * `pValue` preserves the report layer's historical semantics exactly, and
 * `testable` is true iff that p-value is available. The 95% CI for
 * `variant - control` is additive: it is only computed for testable inputs and
 * may still be null when the interval's own preconditions are unmet.
 */
export function compareMetric(
  aggregation: MetricAggregation,
  control: MetricSample,
  variant: MetricSample,
): MetricComparison {
  const pValue = pValueFor(aggregation, control, variant);
  if (pValue === null) {
    return {
      pValue: null,
      ciLow: null,
      ciHigh: null,
      standardError: null,
      testable: false,
    };
  }

  const interval = confidenceInterval(aggregation, control, variant);
  return {
    pValue,
    ciLow: interval?.ciLow ?? null,
    ciHigh: interval?.ciHigh ?? null,
    standardError: interval?.standardError ?? null,
    testable: true,
  };
}
