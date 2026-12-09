import { describe, expect, it } from "vitest";
import { buildSliceRows, UNKNOWN_DIMENSION_VALUE } from "./slice-rows";
import type {
  SliceMetricComparison,
  SliceReport,
  SliceSrmResult,
  SliceValueResult,
} from "./slice-types";

function srm(): SliceSrmResult {
  return {
    available: true,
    chi2: 0,
    df: 1,
    p: 1,
    breached: false,
    expected: [],
    observed: [],
  };
}

function metric(
  control: number | null,
  variant: number | null,
  upliftRel: number | null,
): SliceMetricComparison {
  return {
    metric_id: "metric-1",
    name: "CTR",
    aggregation: "rate",
    direction: "higher_better",
    is_primary: true,
    is_guardrail: false,
    control_value: control,
    variant_value: variant,
    uplift_abs: null,
    uplift_rel: upliftRel,
    p_value: upliftRel === null ? null : 0.01,
    ci_low: upliftRel === null ? null : 0.01,
    ci_high: upliftRel === null ? null : 0.2,
    significant: upliftRel !== null,
  };
}

function value(
  sliceValue: string,
  sliceN: number,
  variants: SliceValueResult["variants"],
): SliceValueResult {
  return {
    value: sliceValue,
    n: sliceN,
    variants,
    srm: srm(),
    status: "ok",
    insufficient_reasons: [],
  };
}

const report: SliceReport = {
  experiment_id: "exp-1",
  dimension: "device",
  day_range: { start: "2026-12-08", end: "2026-12-08" },
  values: [
    value("mobile", 900, [
      {
        variant_key: "control",
        is_control: true,
        n: 500,
        metrics: [metric(0.1, 0.1, null)],
      },
      {
        variant_key: "a",
        is_control: false,
        n: 300,
        metrics: [metric(0.1, 0.2, 1)],
      },
      {
        variant_key: "b",
        is_control: false,
        n: 100,
        metrics: [metric(0.1, 0.15, 0.5)],
      },
    ]),
    value("tablet", 40, [
      {
        variant_key: "control",
        is_control: true,
        n: 40,
        metrics: [metric(0.1, 0.1, null)],
      },
    ]),
    value(UNKNOWN_DIMENSION_VALUE, 5, [
      {
        variant_key: "control",
        is_control: true,
        n: 5,
        metrics: [metric(0.1, 0.1, null)],
      },
    ]),
  ],
  data_quality: {
    dimension: "device",
    total_events: 945,
    unknown_events: 5,
    missing_dimension_rate: 5 / 945,
    coverage: { status: "unknown", reason: "context_sampling_not_configured" },
    backfill_facts_excluded: 0,
  },
  computed_at: "2026-12-09T00:00:00.000Z",
};

describe("buildSliceRows", () => {
  it("uses each treatment arm's own n, not the whole-slice total", () => {
    const rows = buildSliceRows(report, "metric-1");

    expect(rows.map((row) => row.variantKey)).toEqual(["a", "b", null, null]);
    expect(rows[0]!.n).toBe(300);
    expect(rows[1]!.n).toBe(100);
    // The slice total is 900, so a whole-slice n would misreport both arms.
    expect(rows[0]!.n).not.toBe(900);
    expect(rows[1]!.n).not.toBe(900);
  });

  it("keeps the control and treatment metric values on each row", () => {
    const rows = buildSliceRows(report, "metric-1");

    expect(rows[0]).toMatchObject({
      value: "mobile",
      variantKey: "a",
      controlValue: 0.1,
      variantValue: 0.2,
      upliftRel: 1,
    });
    expect(rows[1]).toMatchObject({
      value: "mobile",
      variantKey: "b",
      controlValue: 0.1,
      variantValue: 0.15,
      upliftRel: 0.5,
    });
  });

  it("falls back to slice.n for a slice with no treatment variant", () => {
    const rows = buildSliceRows(report, "metric-1");

    const tablet = rows.find((row) => row.value === "tablet")!;
    expect(tablet.n).toBe(40);
    expect(tablet.variantKey).toBeNull();
  });

  it("leaves the unknown sentinel raw for the component to localize", () => {
    const rows = buildSliceRows(report, "metric-1");

    const unknown = rows.find((row) => row.value === UNKNOWN_DIMENSION_VALUE)!;
    expect(unknown.value).toBe("__unknown__");
  });
});
