import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  configVersions,
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  reportSnapshots,
  rollups,
  variants,
} from "../src/db/schema";
import { computeReport, refreshReportSnapshot } from "../src/reports/compute";
import { openTestDb } from "./support/sqlite";

const TENANT_ID = "tenant-report";
const LAYER_ID = "layer-report";
const EXPERIMENT_ID = "experiment-report";
const CTR_METRIC_ID = "metric-ctr";
const EXIT_METRIC_ID = "metric-exit";
const DAY = "2026-12-01";

/**
 * Seed one running experiment with a primary rate metric (CTR) and a
 * lower-is-better guardrail (exit rate). Treatment receives the same exposure
 * count as control (so SRM is balanced) but a 25% higher CTR over a large
 * enough sample to be significant.
 */
async function seedReport(db: Awaited<ReturnType<typeof openTestDb>>["db"]) {
  await db.insert(layers).values({
    id: LAYER_ID,
    tenantId: TENANT_ID,
    name: "Ranking",
    salt: "1a2b3c4d5e6f7081",
  });
  await db.insert(experiments).values({
    id: EXPERIMENT_ID,
    tenantId: TENANT_ID,
    layerId: LAYER_ID,
    name: "Ranking v2",
    status: "running",
    rangeStart: 0,
    rangeEnd: 10_000,
    unallocated: "control",
    createdBy: "user-report",
  });
  await db.insert(variants).values([
    {
      id: "variant-report-control",
      experimentId: EXPERIMENT_ID,
      key: "control",
      name: "Control",
      payload: { ranking: "baseline" },
      subStart: 0,
      subEnd: 5_000,
      isControl: true,
    },
    {
      id: "variant-report-treatment",
      experimentId: EXPERIMENT_ID,
      key: "treatment",
      name: "Treatment",
      payload: { ranking: "personalized" },
      subStart: 5_000,
      subEnd: 10_000,
      isControl: false,
    },
  ]);
  await db.insert(configVersions).values({
    id: "config-report-v1",
    experimentId: EXPERIMENT_ID,
    version: 1,
    changeSummary: "initial",
    snapshot: { experiment: {}, variants: [] },
  });
  await db.insert(metricDefinitions).values([
    {
      id: CTR_METRIC_ID,
      tenantId: TENANT_ID,
      name: "CTR",
      eventName: "click",
      aggregation: "rate",
      direction: "higher_better",
      isGuardrail: false,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    },
    {
      id: EXIT_METRIC_ID,
      tenantId: TENANT_ID,
      name: "Exit rate",
      eventName: "exit",
      aggregation: "rate",
      direction: "lower_better",
      isGuardrail: true,
      createdAt: new Date("2026-01-01T00:00:01Z"),
    },
  ]);
  await db.insert(experimentMetrics).values([
    {
      id: "em-report-ctr",
      experimentId: EXPERIMENT_ID,
      metricId: CTR_METRIC_ID,
      isPrimary: true,
      createdAt: new Date("2026-01-02T00:00:00Z"),
    },
    {
      id: "em-report-exit",
      experimentId: EXPERIMENT_ID,
      metricId: EXIT_METRIC_ID,
      isPrimary: false,
      createdAt: new Date("2026-01-02T00:00:01Z"),
    },
  ]);
  await db.insert(rollups).values([
    {
      id: "rollup-control-ctr",
      experimentId: EXPERIMENT_ID,
      variantKey: "control",
      metricId: CTR_METRIC_ID,
      day: DAY,
      source: "ingest",
      numerator: 800,
      denominator: 10_000,
    },
    {
      id: "rollup-treatment-ctr",
      experimentId: EXPERIMENT_ID,
      variantKey: "treatment",
      metricId: CTR_METRIC_ID,
      day: DAY,
      source: "ingest",
      numerator: 1_000,
      denominator: 10_000,
    },
    {
      id: "rollup-control-exit",
      experimentId: EXPERIMENT_ID,
      variantKey: "control",
      metricId: EXIT_METRIC_ID,
      day: DAY,
      source: "ingest",
      numerator: 550,
      denominator: 10_000,
    },
    {
      id: "rollup-treatment-exit",
      experimentId: EXPERIMENT_ID,
      variantKey: "treatment",
      metricId: EXIT_METRIC_ID,
      day: DAY,
      source: "ingest",
      numerator: 520,
      denominator: 10_000,
    },
  ]);
}

describe("computeReport", () => {
  it("computes uplift, SRM and the suggested conclusion from rollups", async () => {
    const { db, close } = openTestDb();
    try {
      await seedReport(db);
      const report = await computeReport(db, EXPERIMENT_ID);

      expect(report.experiment_id).toBe(EXPERIMENT_ID);
      expect(report.status).toBe("running");
      expect(report.config_version).toBe(1);
      expect(report.day_range).toEqual({ start: DAY, end: DAY });
      expect(report.primary_metric_id).toBe(CTR_METRIC_ID);
      expect(report.variants).toHaveLength(2);

      const control = report.variants.find((variant) => variant.key === "control")!;
      const treatment = report.variants.find(
        (variant) => variant.key === "treatment",
      )!;
      const controlCtr = control.metrics.find(
        (metric) => metric.metric_id === CTR_METRIC_ID,
      )!;
      const treatmentCtr = treatment.metrics.find(
        (metric) => metric.metric_id === CTR_METRIC_ID,
      )!;

      expect(controlCtr.value).toBeCloseTo(0.08);
      expect(controlCtr.uplift_rel).toBeNull();
      expect(controlCtr.p_value).toBeNull();
      expect(treatmentCtr.value).toBeCloseTo(0.1);
      expect(treatmentCtr.uplift_abs).toBeCloseTo(0.02);
      expect(treatmentCtr.uplift_rel).toBeCloseTo(0.25);
      expect(treatmentCtr.significant).toBe(true);
      expect(treatmentCtr.p_value!).toBeLessThan(0.05);

      // Balanced exposures over a 50/50 split: no SRM breach.
      expect(report.srm.available).toBe(true);
      expect(report.srm.breached).toBe(false);
      expect(report.srm.expected).toEqual([
        { variant_key: "control", share: 0.5 },
        { variant_key: "treatment", share: 0.5 },
      ]);
      expect(report.srm.observed).toEqual([
        { variant_key: "control", count: 10_000 },
        { variant_key: "treatment", count: 10_000 },
      ]);

      // The lower exit rate is an improvement, not a guardrail breach.
      expect(report.guardrails).toHaveLength(1);
      expect(report.guardrails[0]!.metric_id).toBe(EXIT_METRIC_ID);
      expect(report.guardrails[0]!.breached).toBe(false);
      expect(report.alerts).toEqual([]);
      expect(report.suggested_conclusion.type).toBe("rollout");
      expect(report.suggested_conclusion.variant_key).toBe("treatment");
    } finally {
      close();
    }
  });

  it("rejects an unknown experiment", async () => {
    const { db, close } = openTestDb();
    try {
      await expect(computeReport(db, "missing")).rejects.toThrow(
        /experiment not found/,
      );
    } finally {
      close();
    }
  });
});

describe("refreshReportSnapshot", () => {
  it("upserts exactly one snapshot per experiment", async () => {
    const { db, close } = openTestDb();
    try {
      await seedReport(db);

      const first = await refreshReportSnapshot(db, EXPERIMENT_ID);
      const second = await refreshReportSnapshot(db, EXPERIMENT_ID);

      const rows = await db
        .select()
        .from(reportSnapshots)
        .where(eq(reportSnapshots.experimentId, EXPERIMENT_ID));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payload).toMatchObject({
        experiment_id: EXPERIMENT_ID,
        suggested_conclusion: { type: "rollout", variant_key: "treatment" },
      });
      expect(rows[0]!.alerts).toEqual([]);
      expect(second.experiment_id).toBe(first.experiment_id);
    } finally {
      close();
    }
  });
});
