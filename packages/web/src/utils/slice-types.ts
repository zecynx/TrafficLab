/**
 * Local mirror of `report.slices` (core `SliceReport`).
 *
 * The web package does not depend on `@trafficlab/core`, so the response shape
 * is duplicated here. Keep it in sync with `packages/core/src/reports/slices.ts`.
 */

export type SliceDimension = "device" | "market" | "category_l1" | "intent_type";

export type SliceStatus = "ok" | "insufficient_data" | "srm_breached";

export type SliceAggregation = "rate" | "count" | "mean";

export type SliceDirection = "higher_better" | "lower_better";

export interface SliceMetricComparison {
  metric_id: string;
  name: string;
  aggregation: SliceAggregation;
  direction: SliceDirection;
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

export interface SliceSrmExpectedShare {
  variant_key: string;
  share: number;
}

export interface SliceSrmObservedCount {
  variant_key: string;
  count: number;
}

/** Mirrors core `SrmResult` (from `reports/analyze.ts`). */
export interface SliceSrmResult {
  available: boolean;
  chi2: number | null;
  df: number;
  p: number | null;
  breached: boolean;
  expected: SliceSrmExpectedShare[];
  observed: SliceSrmObservedCount[];
}

export interface SliceValueResult {
  value: string;
  n: number;
  variants: SliceVariantResult[];
  srm: SliceSrmResult;
  status: SliceStatus;
  insufficient_reasons: string[];
}

export interface SliceDataQuality {
  dimension: SliceDimension;
  total_events: number;
  unknown_events: number;
  missing_dimension_rate: number | null;
  coverage: { status: "unknown"; reason: "context_sampling_not_configured" };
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
