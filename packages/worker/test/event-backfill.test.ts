/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { createDb } from "../src/db/client";
import { actionBase } from "./support/action-base";
import {
  auditLogs,
  configVersions,
  dimensionSets,
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  rollupFacts,
  rollups,
  setupState,
  tenants,
  users,
  variants,
} from "../src/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const BATCH_ID = "batch-2024-01";
const EXPERIMENT_ID = "exp-1";
const METRIC_ID = "metric-1";
const DAY = "2024-01-15";

interface BackfillRow {
  experiment_id: string;
  variant_key: string;
  metric_id: string;
  day: string;
  numerator: number;
  denominator: number;
  sum_squares?: number;
}

interface BackfillBody {
  written: number;
  invalid: number;
  invalid_samples: Array<{ index: number; reason: string }>;
}

/** A queue binding whose `send` records calls instead of enqueuing. */
function mockQueue(): Queue {
  return {
    send: vi.fn(),
    sendBatch: vi.fn(),
    metrics: vi.fn(),
  } as unknown as Queue;
}

/** Seed a tenant/user row and an actor for direct dispatch tests. */
async function seedActor(
  role: "tenant_admin" | "experimenter" | "viewer" = "experimenter",
): Promise<{ tenantId: string; actor: Actor }> {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: `Tenant ${tenantId}` });
  await db.insert(users).values({
    id: userId,
    email: `${userId}@example.com`,
    name: "Actor",
    passwordHash: "unused",
    status: "active",
  });
  return {
    tenantId,
    actor: {
      type: "user",
      userId,
      tenantId,
      role,
      authMethod: "session",
    },
  };
}

/** Insert a layer + experiment directly (backfill only needs existence). */
async function seedExperiment(
  tenantId: string,
  id = EXPERIMENT_ID,
): Promise<string> {
  const layerId = crypto.randomUUID();
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `Layer ${layerId}`,
    salt: "0123456789abcdef",
  });
  await db.insert(experiments).values({
    id,
    tenantId,
    layerId,
    name: `Experiment ${id}`,
    status: "running",
    rangeStart: 0,
    rangeEnd: 10_000,
    createdBy: crypto.randomUUID(),
  });
  return id;
}

/**
 * Bulk-seed experiments (existence lookups only need the rows). They share one
 * layer; rows are inserted one at a time to stay under D1's parameter limit.
 */
async function seedExperiments(
  tenantId: string,
  ids: string[],
): Promise<void> {
  const layerId = crypto.randomUUID();
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `Layer ${layerId}`,
    salt: "0123456789abcdef",
  });
  for (const id of ids) {
    await db.insert(experiments).values({
      id,
      tenantId,
      layerId,
      name: `Experiment ${id}`,
      status: "running",
      rangeStart: 0,
      rangeEnd: 10_000,
      createdBy: crypto.randomUUID(),
    });
  }
}

async function seedMetric(
  tenantId: string,
  id = METRIC_ID,
): Promise<string> {
  await db.insert(metricDefinitions).values({
    id,
    tenantId,
    name: `Metric ${id}`,
    eventName: "purchase",
    aggregation: "rate",
    direction: "higher_better",
  });
  return id;
}

function makeRow(overrides: Partial<BackfillRow> = {}): BackfillRow {
  return {
    experiment_id: EXPERIMENT_ID,
    variant_key: "control",
    metric_id: METRIC_ID,
    day: DAY,
    numerator: 10,
    denominator: 100,
    ...overrides,
  };
}

function dispatchBackfill(actor: Actor, input: unknown): Promise<unknown> {
  return dispatchAction(
    actionBase(db, mockQueue()),
    actor,
    "event.backfill",
    input,
  );
}

async function rollupRows(
  experimentId = EXPERIMENT_ID,
  metricId = METRIC_ID,
  source?: string,
) {
  return db
    .select()
    .from(rollups)
    .where(
      and(
        eq(rollups.experimentId, experimentId),
        eq(rollups.metricId, metricId),
        ...(source === undefined ? [] : [eq(rollups.source, source)]),
      ),
    );
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(rollups);
  await db.delete(rollupFacts);
  await db.delete(dimensionSets);
  await db.delete(experimentMetrics);
  await db.delete(metricDefinitions);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(setupState);
  await db.delete(users);
  await db.delete(tenants);
});

describe("event.backfill", () => {
  it("writes rollup rows with source=backfill:<batch_id> and the submitted values", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId);
    await seedMetric(tenantId);

    const out = (await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows: [
        makeRow({ variant_key: "control", numerator: 12, denominator: 100 }),
        // variant_key is a free string: historical variants need no live row.
        makeRow({
          variant_key: "legacy-checkout-v1",
          day: "2024-01-16",
          numerator: 3.5,
          denominator: 10,
        }),
      ],
    })) as BackfillBody;

    expect(out).toEqual({ written: 2, invalid: 0, invalid_samples: [] });

    const rows = await rollupRows();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          experimentId: EXPERIMENT_ID,
          variantKey: "control",
          metricId: METRIC_ID,
          day: DAY,
          source: `backfill:${BATCH_ID}`,
          numerator: 12,
          denominator: 100,
        }),
        expect.objectContaining({
          experimentId: EXPERIMENT_ID,
          variantKey: "legacy-checkout-v1",
          metricId: METRIC_ID,
          day: "2024-01-16",
          source: `backfill:${BATCH_ID}`,
          numerator: 3.5,
          denominator: 10,
        }),
      ]),
    );
  });

  it("writes a 25-row batch spanning three write chunks", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId);
    await seedMetric(tenantId);

    const rows = Array.from({ length: 25 }, (_, index) =>
      makeRow({
        variant_key: `variant-${index}`,
        numerator: index,
        denominator: 100,
      }),
    );

    const out = (await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows,
    })) as BackfillBody;

    expect(out).toEqual({ written: 25, invalid: 0, invalid_samples: [] });

    // 25 rows at 10 rows/statement → three chunks, all committed.
    const stored = await db.select().from(rollups);
    expect(stored).toHaveLength(25);
    expect(new Set(stored.map((row) => row.variantKey)).size).toBe(25);
    expect(stored.every((row) => row.source === `backfill:${BATCH_ID}`)).toBe(
      true,
    );
  });

  it(
    "writes the 1000-row maximum across more than 100 experiments (chunked lookups)",
    async () => {
      const { tenantId, actor } = await seedActor();
      const experimentIds = Array.from(
        { length: 125 },
        (_, index) => `exp-bulk-${index}`,
      );
      await seedExperiments(tenantId, experimentIds);
      await seedMetric(tenantId);

      // 125 experiments × 8 variants = the 1000-row request maximum.
      const rows = experimentIds.flatMap((experimentId, experimentIndex) =>
        Array.from({ length: 8 }, (_, variantIndex) =>
          makeRow({
            experiment_id: experimentId,
            variant_key: `variant-${variantIndex}`,
            day: `2024-01-0${variantIndex + 1}`,
            numerator: experimentIndex + variantIndex,
            denominator: 100 + variantIndex,
          }),
        ),
      );
      expect(rows).toHaveLength(1000);

      const out = (await dispatchBackfill(actor, {
        batch_id: "batch-max",
        rows,
      })) as BackfillBody;

      expect(out).toEqual({ written: 1000, invalid: 0, invalid_samples: [] });

      const stored = await db.select().from(rollups);
      expect(stored).toHaveLength(1000);
      expect(new Set(stored.map((row) => row.experimentId)).size).toBe(125);
    },
    30_000,
  );

  it("overwrites in place when the same batch_id is re-sent with different values", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId);
    await seedMetric(tenantId);

    const first = (await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows: [makeRow({ numerator: 10, denominator: 100 })],
    })) as BackfillBody;
    const second = (await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows: [makeRow({ numerator: 7, denominator: 70 })],
    })) as BackfillBody;

    expect(first.written).toBe(1);
    expect(second.written).toBe(1);

    // Batch overwrite semantics: the row is replaced, never accumulated.
    const rows = await rollupRows(EXPERIMENT_ID, METRIC_ID, `backfill:${BATCH_ID}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      variantKey: "control",
      day: DAY,
      source: `backfill:${BATCH_ID}`,
      numerator: 7,
      denominator: 70,
    });
  });

  it("accepts sum_squares and overwrites it under batch semantics", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId);
    await seedMetric(tenantId);

    await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows: [makeRow({ numerator: 60, denominator: 3, sum_squares: 1400 })],
    });

    let rows = await rollupRows(EXPERIMENT_ID, METRIC_ID, `backfill:${BATCH_ID}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      numerator: 60,
      denominator: 3,
      sumSquares: 1400,
    });

    // Re-sending the same batch overwrites the accumulator, never adds to it.
    await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows: [makeRow({ numerator: 6, denominator: 2, sum_squares: 20 })],
    });

    rows = await rollupRows(EXPERIMENT_ID, METRIC_ID, `backfill:${BATCH_ID}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      numerator: 6,
      denominator: 2,
      sumSquares: 20,
    });

    // Omitted sum_squares defaults to 0 (an older caller cannot invent one).
    await dispatchBackfill(actor, {
      batch_id: "batch-omitted",
      rows: [makeRow({ numerator: 3, denominator: 2 })],
    });
    const omitted = await rollupRows(
      EXPERIMENT_ID,
      METRIC_ID,
      "backfill:batch-omitted",
    );
    expect(omitted[0]!.sumSquares).toBe(0);
  });

  it("rejects a non-finite sum_squares row without failing the batch", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId);
    await seedMetric(tenantId);

    const out = (await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows: [
        makeRow({ numerator: 1, denominator: 2, sum_squares: 5 }),
        makeRow({
          variant_key: "bad",
          sum_squares: Number.POSITIVE_INFINITY,
        }),
      ],
    })) as BackfillBody;

    expect(out.written).toBe(1);
    expect(out.invalid).toBe(1);
    expect(out.invalid_samples).toEqual([
      { index: 1, reason: "invalid_sum_squares" },
    ]);
  });

  it("keeps different batch_ids independent (report layer sums across sources)", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId);
    await seedMetric(tenantId);

    await dispatchBackfill(actor, {
      batch_id: "batch-a",
      rows: [makeRow({ numerator: 1, denominator: 10 })],
    });
    await dispatchBackfill(actor, {
      batch_id: "batch-b",
      rows: [makeRow({ numerator: 2, denominator: 20 })],
    });

    const rows = await rollupRows();
    expect(rows).toHaveLength(2);
    const bySource = new Map(rows.map((row) => [row.source, row]));
    expect(bySource.get("backfill:batch-a")).toMatchObject({
      numerator: 1,
      denominator: 10,
    });
    expect(bySource.get("backfill:batch-b")).toMatchObject({
      numerator: 2,
      denominator: 20,
    });

    // M4 report semantics: distinct sources are additive at read time.
    expect(rows.reduce((total, row) => total + row.numerator, 0)).toBe(3);
    expect(rows.reduce((total, row) => total + row.denominator, 0)).toBe(30);
  });

  it("rejects unknown or cross-tenant experiment/metric rows as invalid samples while writing valid rows", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId, EXPERIMENT_ID);
    await seedMetric(tenantId, METRIC_ID);

    // A second tenant owns its own experiment and metric; the actor must not see them.
    const { tenantId: otherTenantId } = await seedActor("tenant_admin");
    await seedExperiment(otherTenantId, "exp-other-tenant");
    await seedMetric(otherTenantId, "metric-other-tenant");

    const out = (await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows: [
        makeRow(),
        makeRow({ experiment_id: "exp-missing" }),
        makeRow({ experiment_id: "exp-other-tenant" }),
        makeRow({ metric_id: "metric-other-tenant" }),
        makeRow({ metric_id: "metric-missing" }),
        makeRow({ day: "2024/01/15" }),
        makeRow({ variant_key: "x".repeat(33) }),
        makeRow({ numerator: "12" as unknown as number }),
        makeRow({ variant_key: "treatment", numerator: 5, denominator: 25 }),
      ],
    })) as BackfillBody;

    expect(out.written).toBe(2);
    expect(out.invalid).toBe(7);
    expect(out.invalid_samples).toEqual([
      { index: 1, reason: "unknown_experiment" },
      { index: 2, reason: "unknown_experiment" },
      { index: 3, reason: "unknown_metric" },
    ]);

    const rows = await rollupRows();
    expect(rows.map((row) => row.variantKey).sort()).toEqual([
      "control",
      "treatment",
    ]);
    expect(rows.every((row) => row.source === `backfill:${BATCH_ID}`)).toBe(true);
  });

  it("rejects calendar-invalid days such as 2024-02-31", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId);
    await seedMetric(tenantId);

    const out = (await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows: [makeRow({ day: "2024-02-31" })],
    })) as BackfillBody;

    expect(out).toEqual({
      written: 0,
      invalid: 1,
      invalid_samples: [{ index: 0, reason: "invalid_day" }],
    });
    expect(await db.select().from(rollups)).toHaveLength(0);
  });

  it("coexists with ingest rows on the same rollup key (different source, no clobber)", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId);
    await seedMetric(tenantId);

    await db.insert(rollups).values({
      id: crypto.randomUUID(),
      experimentId: EXPERIMENT_ID,
      variantKey: "control",
      metricId: METRIC_ID,
      day: DAY,
      source: "ingest",
      numerator: 3,
      denominator: 10,
    });

    await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows: [makeRow({ numerator: 30, denominator: 100 })],
    });

    const rows = await rollupRows();
    expect(rows).toHaveLength(2);
    const bySource = new Map(rows.map((row) => [row.source, row]));
    expect(bySource.get("ingest")).toMatchObject({
      numerator: 3,
      denominator: 10,
    });
    expect(bySource.get(`backfill:${BATCH_ID}`)).toMatchObject({
      numerator: 30,
      denominator: 100,
    });

    // The report layer adds both sources; the ingest row was not modified.
    expect(rows.reduce((total, row) => total + row.numerator, 0)).toBe(33);
    expect(rows.reduce((total, row) => total + row.denominator, 0)).toBe(110);
  });

  it("rejects envelope violations with 400 invalid_params and writes nothing", async () => {
    const { actor } = await seedActor();

    const invalids: unknown[] = [
      { batch_id: "", rows: [makeRow()] },
      { batch_id: "x".repeat(65), rows: [makeRow()] },
      { batch_id: BATCH_ID, rows: [] },
      {
        batch_id: BATCH_ID,
        rows: Array.from({ length: 1001 }, () => makeRow()),
      },
    ];

    for (const input of invalids) {
      await expect(dispatchBackfill(actor, input)).rejects.toMatchObject({
        status: 400,
        code: "invalid_params",
      });
    }

    expect(await db.select().from(rollups)).toHaveLength(0);
  });

  it("forbids viewers", async () => {
    const { tenantId, actor } = await seedActor("viewer");
    await seedExperiment(tenantId);
    await seedMetric(tenantId);

    await expect(
      dispatchBackfill(actor, { batch_id: BATCH_ID, rows: [makeRow()] }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(await db.select().from(rollups)).toHaveLength(0);
  });

  it("writes a summary audit row with detail=null", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId);
    await seedMetric(tenantId);

    await dispatchBackfill(actor, {
      batch_id: BATCH_ID,
      rows: [makeRow()],
    });

    const rows = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "event.backfill"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toBeNull();
    expect(rows[0]!.entity).toBe("event");
  });
});
