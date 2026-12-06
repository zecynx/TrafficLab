/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client";
import {
  experiments,
  layers,
  metricDefinitions,
  reportSnapshots,
  rollups,
  tenants,
  variants,
} from "../src/db/schema";
import type { Env } from "../src/env";
import { loadVariantSums, metricValue } from "../src/reports/data";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const DAY = "2024-01-15";

interface RollupSeed {
  experimentId: string;
  variantKey: string;
  metricId: string;
  source: string;
  numerator: number;
  denominator: number;
  sumSquares?: number;
  day?: string;
}

async function seedExperiment(): Promise<{
  tenantId: string;
  experimentId: string;
}> {
  const tenantId = crypto.randomUUID();
  const layerId = crypto.randomUUID();
  const experimentId = crypto.randomUUID();

  await db.insert(tenants).values({ id: tenantId, name: `Tenant ${tenantId}` });
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `Layer ${layerId}`,
    salt: "0123456789abcdef",
  });
  await db.insert(experiments).values({
    id: experimentId,
    tenantId,
    layerId,
    name: `Experiment ${experimentId}`,
    status: "running",
    rangeStart: 0,
    rangeEnd: 10_000,
    createdBy: crypto.randomUUID(),
  });

  return { tenantId, experimentId };
}

async function seedVariant(
  experimentId: string,
  key: string,
  isControl: boolean,
  subStart: number,
  subEnd: number,
): Promise<void> {
  await db.insert(variants).values({
    id: crypto.randomUUID(),
    experimentId,
    key,
    name: key,
    payload: { key },
    subStart,
    subEnd,
    isControl,
  });
}

async function seedMetric(
  tenantId: string,
  aggregation: "rate" | "count" | "mean" = "rate",
): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(metricDefinitions).values({
    id,
    tenantId,
    name: `Metric ${id}`,
    eventName: "purchase",
    aggregation,
    direction: "higher_better",
  });
  return id;
}

async function addRollup(seed: RollupSeed): Promise<void> {
  await db.insert(rollups).values({
    id: crypto.randomUUID(),
    experimentId: seed.experimentId,
    variantKey: seed.variantKey,
    metricId: seed.metricId,
    day: seed.day ?? DAY,
    source: seed.source,
    numerator: seed.numerator,
    denominator: seed.denominator,
    sumSquares: seed.sumSquares ?? 0,
  });
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(reportSnapshots);
  await db.delete(rollups);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(metricDefinitions);
  await db.delete(tenants);
});

describe("loadVariantSums", () => {
  it("sums ingest and backfill sources for the same rollup key exactly once", async () => {
    const { tenantId, experimentId } = await seedExperiment();
    const metricId = await seedMetric(tenantId);

    await addRollup({
      experimentId,
      variantKey: "control",
      metricId,
      source: "ingest",
      numerator: 5,
      denominator: 10,
      sumSquares: 30,
    });
    await addRollup({
      experimentId,
      variantKey: "control",
      metricId,
      source: "backfill:batch-1",
      numerator: 7,
      denominator: 20,
      sumSquares: 45,
    });

    const sums = await loadVariantSums(db, experimentId);

    // Review Focus #3: 5 (ingest) + 7 (backfill) = 12, with no dropped or
    // double-counted source. The mean-metric accumulator sums the same way.
    expect(sums.size).toBe(1);
    expect(sums.get("control")?.size).toBe(1);
    expect(sums.get("control")?.get(metricId)).toEqual({
      numerator: 12,
      denominator: 30,
      sumSquares: 75,
      legacyRows: 0,
    });

    // Reading twice must be stable: the aggregation is read-only.
    const again = await loadVariantSums(db, experimentId);
    expect(again.get("control")?.get(metricId)).toEqual({
      numerator: 12,
      denominator: 30,
      sumSquares: 75,
      legacyRows: 0,
    });
  });

  it("counts pre-M4 mean rows with a zero sum_squares accumulator", async () => {
    const { tenantId, experimentId } = await seedExperiment();
    const metricId = await seedMetric(tenantId, "mean");

    // Legacy M3 row: numerator present, x² accumulator absent.
    await addRollup({
      experimentId,
      variantKey: "control",
      metricId,
      source: "ingest",
      numerator: 10,
      denominator: 4,
      sumSquares: 0,
    });
    // Post-M4 row with a real accumulator.
    await addRollup({
      experimentId,
      variantKey: "control",
      metricId,
      source: "backfill:m4",
      numerator: 12,
      denominator: 4,
      sumSquares: 30,
    });

    const sums = await loadVariantSums(db, experimentId);

    expect(sums.get("control")?.get(metricId)).toEqual({
      numerator: 22,
      denominator: 8,
      sumSquares: 30,
      legacyRows: 1,
    });
  });

  it("isolates variants and metrics within an experiment and ignores other experiments", async () => {
    const { tenantId, experimentId } = await seedExperiment();
    const otherExperiment = await seedExperiment();
    const rateMetricId = await seedMetric(tenantId, "rate");
    const meanMetricId = await seedMetric(tenantId, "mean");

    await seedVariant(experimentId, "control", true, 0, 5000);
    await seedVariant(experimentId, "treatment", false, 5000, 10_000);

    await addRollup({
      experimentId,
      variantKey: "control",
      metricId: rateMetricId,
      source: "ingest",
      numerator: 3,
      denominator: 10,
    });
    await addRollup({
      experimentId,
      variantKey: "treatment",
      metricId: rateMetricId,
      source: "ingest",
      numerator: 8,
      denominator: 10,
    });
    await addRollup({
      experimentId,
      variantKey: "control",
      metricId: meanMetricId,
      source: "ingest",
      numerator: 10,
      denominator: 2,
      sumSquares: 52,
    });
    await addRollup({
      experimentId,
      variantKey: "treatment",
      metricId: meanMetricId,
      source: "ingest",
      numerator: 6,
      denominator: 2,
      sumSquares: 20,
    });
    // A different experiment's rows must never leak into this experiment.
    const otherMetricId = await seedMetric(otherExperiment.tenantId, "rate");
    await addRollup({
      experimentId: otherExperiment.experimentId,
      variantKey: "control",
      metricId: otherMetricId,
      source: "ingest",
      numerator: 999,
      denominator: 1000,
    });

    const sums = await loadVariantSums(db, experimentId);

    expect(sums.size).toBe(2);
    expect(sums.get("control")?.get(rateMetricId)).toEqual({
      numerator: 3,
      denominator: 10,
      sumSquares: 0,
      // Rate rows keep sum_squares = 0 by design; the legacy heuristic is only
      // consulted for mean metrics, so a rate row is counted here but harmless.
      legacyRows: 1,
    });
    expect(sums.get("treatment")?.get(rateMetricId)).toEqual({
      numerator: 8,
      denominator: 10,
      sumSquares: 0,
      legacyRows: 1,
    });
    expect(sums.get("control")?.get(meanMetricId)).toEqual({
      numerator: 10,
      denominator: 2,
      sumSquares: 52,
      legacyRows: 0,
    });
    expect(sums.get("treatment")?.get(meanMetricId)).toEqual({
      numerator: 6,
      denominator: 2,
      sumSquares: 20,
      legacyRows: 0,
    });
  });

  it("returns an empty map when the experiment has no rollups", async () => {
    const { experimentId } = await seedExperiment();
    expect(await loadVariantSums(db, experimentId)).toEqual(new Map());
  });
});

describe("metricValue", () => {
  it("computes rate, count, and mean values from their accumulators", () => {
    expect(metricValue("rate", 5, 10)).toBe(0.5);
    // count = event count / exposure count (v1 per-unit approximation)
    expect(metricValue("count", 7, 10)).toBe(0.7);
    // mean = sum of values / number of value rows
    expect(metricValue("mean", 42, 10)).toBe(4.2);
  });

  it("returns null whenever the denominator is zero", () => {
    for (const aggregation of ["rate", "count", "mean"] as const) {
      expect(metricValue(aggregation, 5, 0)).toBeNull();
    }
  });

  it("keeps a genuine zero numerator as 0 rather than null", () => {
    expect(metricValue("rate", 0, 10)).toBe(0);
    expect(metricValue("count", 0, 10)).toBe(0);
    expect(metricValue("mean", 0, 10)).toBe(0);
  });
});

describe("reportSnapshots", () => {
  it("persists payload and alerts as JSON with a computed timestamp", async () => {
    const { experimentId } = await seedExperiment();
    const payload = {
      experiment_id: experimentId,
      variants: [{ key: "control", metrics: [] }],
      alerts: [],
    };
    const alerts = [{ type: "srm_breached", text: "skewed" }];

    await db.insert(reportSnapshots).values({
      id: crypto.randomUUID(),
      experimentId,
      payload,
      alerts,
    });

    const rows = await db.select().from(reportSnapshots);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ experimentId, payload, alerts });
    expect(rows[0]!.computedAt).toBeInstanceOf(Date);
  });
});
