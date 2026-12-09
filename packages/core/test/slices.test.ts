import { describe, expect, it } from "vitest";
import { experimentMetrics, metricDefinitions } from "../src/db/schema";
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
      const control = mobile.variants.find((variant) => variant.is_control)!;
      // A control arm compared with itself must not fabricate a self p-value,
      // interval, or uplift.
      for (const metric of control.metrics) {
        expect(metric.control_value).toBe(metric.variant_value);
        expect(metric.p_value).toBeNull();
        expect(metric.ci_low).toBeNull();
        expect(metric.ci_high).toBeNull();
        expect(metric.uplift_abs).toBeNull();
        expect(metric.uplift_rel).toBeNull();
        expect(metric.significant).toBe(false);
      }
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

  it("keeps values that have exposure facts but no requested-metric facts", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedSliceFixture(db);
      // A second requested metric with no facts at all. Narrowing `metricIds`
      // to it hides the canonical exposure metric from the comparison sums,
      // but its facts must still make the values visible with their n.
      await db.insert(metricDefinitions).values({
        id: "metric-extra",
        tenantId: fixture.tenantId,
        name: "Extra mean",
        eventName: "purchase",
        aggregation: "mean",
        direction: "higher_better",
        createdAt: new Date("2026-02-01T00:00:00Z"),
      });
      await db.insert(experimentMetrics).values({
        id: "em-extra",
        experimentId: fixture.experimentId,
        metricId: "metric-extra",
        isPrimary: false,
        createdAt: new Date("2026-02-01T00:00:00Z"),
      });

      const report = await computeSlices(db, fixture.experimentId, "device", {
        metricIds: ["metric-extra"],
      });
      const mobile = report.values.find((row) => row.value === "mobile");
      expect(mobile).toBeDefined();
      expect(mobile!.n).toBe(580);
      const treatment = mobile!.variants.find(
        (variant) => !variant.is_control,
      )!;
      expect(treatment.metrics).toHaveLength(1);
      expect(treatment.metrics[0]).toMatchObject({
        metric_id: "metric-extra",
        control_value: null,
        variant_value: null,
      });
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
