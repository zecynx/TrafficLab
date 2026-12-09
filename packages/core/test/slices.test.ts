import { describe, expect, it } from "vitest";
import { computeSlices } from "../src/reports/slices";
import { openTestDb } from "./support/sqlite";
import { seedSliceFixture } from "./support/slice-fixture";

describe("computeSlices", () => {
  it("returns per-value uplift, CI, n, per-slice SRM, and unknown data quality", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedSliceFixture(db);
      const report = await computeSlices(db, fixture.experimentId, "device");
      expect(report.values.map((row) => row.value)).toEqual([
        "mobile",
        "__unknown__",
        "tablet",
      ]);
      const mobile = report.values.find((row) => row.value === "mobile")!;
      expect(mobile.n).toBe(580);
      expect(mobile.status).toBe("srm_breached");
      expect(mobile.srm.available).toBe(true);
      expect(mobile.srm.breached).toBe(true);
      expect(
        mobile.variants.find((variant) => variant.is_control)!.metrics[0]!.ci_low,
      ).not.toBeNull();
      expect(
        mobile.variants
          .flatMap((variant) => variant.metrics)
          .every((metric) => !metric.significant),
      ).toBe(true);
      expect(report.data_quality.dimension).toBe("device");
      expect(report.data_quality.total_events).toBe(800);
      expect(report.data_quality.unknown_events).toBe(200);
      expect(report.data_quality.coverage).toEqual({
        status: "unknown",
        reason: "context_sampling_not_configured",
      });
      expect(report.data_quality.missing_dimension_rate).toBeCloseTo(0.25, 10);
      expect(report.data_quality.backfill_facts_excluded).toBe(1);
      expect(report.day_range).toEqual({ start: "2026-12-08", end: "2026-12-08" });
    } finally {
      close();
    }
  });

  it("marks a small slice as insufficient_data and never significant", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedSliceFixture(db);
      const report = await computeSlices(db, fixture.experimentId, "device");
      const tablet = report.values.find((row) => row.value === "tablet")!;
      expect(tablet.n).toBe(20);
      expect(tablet.status).toBe("insufficient_data");
      expect(tablet.insufficient_reasons).toContain("small_sample");
      expect(
        tablet.variants
          .flatMap((variant) => variant.metrics)
          .every((metric) => !metric.significant),
      ).toBe(true);
    } finally {
      close();
    }
  });

  it("limits values but always keeps unknown unless explicitly excluded", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedSliceFixture(db);

      const limited = await computeSlices(db, fixture.experimentId, "device", {
        limit: 1,
      });
      expect(limited.values.map((row) => row.value)).toEqual([
        "mobile",
        "__unknown__",
      ]);

      const excluded = await computeSlices(db, fixture.experimentId, "device", {
        limit: 1,
        includeUnknown: false,
      });
      expect(excluded.values.map((row) => row.value)).toEqual(["mobile"]);
      // Excluding unknown from the slice list never hides it from data quality.
      expect(excluded.data_quality.unknown_events).toBe(200);
      expect(excluded.data_quality.missing_dimension_rate).toBeCloseTo(0.25, 10);
    } finally {
      close();
    }
  });
});
