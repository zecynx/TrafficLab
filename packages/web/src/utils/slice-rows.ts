import type {
  SliceAggregation,
  SliceMetricComparison,
  SliceReport,
  SliceStatus,
  SliceValueResult,
  SliceVariantResult,
} from "./slice-types";

/** Reserved core value for facts whose dimension could not be resolved. */
export const UNKNOWN_DIMENSION_VALUE = "__unknown__";

/** One table row: a slice value × one non-control variant. */
export interface SliceRow {
  key: string;
  /** Raw slice value (the component localizes the unknown sentinel). */
  value: string;
  /** Arm sample size: the row's own variant, or the slice/control with none. */
  n: number;
  variantKey: string | null;
  controlValue: number | null;
  variantValue: number | null;
  upliftRel: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  pValue: number | null;
  significant: boolean;
  status: SliceStatus;
  reasons: string[];
  aggregation: SliceAggregation | null;
}

/**
 * The report is requested with the primary metric id, so that metric is the
 * one to show. Fall back to the variant's own primary metric, then its first
 * metric, when the request was not narrowed.
 */
function pickMetric(
  variant: SliceVariantResult | null,
  primaryMetricId: string | null,
): SliceMetricComparison | null {
  if (variant === null) return null;
  if (primaryMetricId !== null) {
    const requested = variant.metrics.find(
      (metric) => metric.metric_id === primaryMetricId,
    );
    if (requested !== undefined) return requested;
  }
  return (
    variant.metrics.find((metric) => metric.is_primary) ??
    variant.metrics[0] ??
    null
  );
}

function buildRow(
  slice: SliceValueResult,
  variant: SliceVariantResult | null,
  primaryMetricId: string | null,
): SliceRow {
  const metric = pickMetric(variant, primaryMetricId);
  const isTreatment = variant !== null && !variant.is_control;
  return {
    key: `${slice.value}:${variant?.variant_key ?? "__none__"}`,
    value: slice.value,
    // Per-variant rows report that arm's own n. A slice with no treatment
    // variant has only the control arm, so its slice total is the control n.
    n: variant === null ? slice.n : variant.n,
    variantKey: isTreatment ? variant.variant_key : null,
    controlValue: metric?.control_value ?? null,
    variantValue: isTreatment ? (metric?.variant_value ?? null) : null,
    upliftRel: isTreatment ? (metric?.uplift_rel ?? null) : null,
    ciLow: isTreatment ? (metric?.ci_low ?? null) : null,
    ciHigh: isTreatment ? (metric?.ci_high ?? null) : null,
    pValue: isTreatment ? (metric?.p_value ?? null) : null,
    significant: isTreatment ? (metric?.significant ?? false) : false,
    status: slice.status,
    reasons: slice.insufficient_reasons,
    aggregation: metric?.aggregation ?? null,
  };
}

/**
 * R8: experiments may have several non-control variants, so emit one row per
 * slice value × non-control variant. A slice with no treatment variant still
 * gets one row with the variant columns blank.
 */
export function buildSliceRows(
  report: SliceReport,
  primaryMetricId: string | null,
): SliceRow[] {
  const result: SliceRow[] = [];
  for (const slice of report.values) {
    const treatments = slice.variants.filter((variant) => !variant.is_control);
    if (treatments.length === 0) {
      result.push(buildRow(slice, null, primaryMetricId));
      continue;
    }
    for (const variant of treatments) {
      result.push(buildRow(slice, variant, primaryMetricId));
    }
  }
  return result;
}
