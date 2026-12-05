/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client";
import {
  eventDedup,
  eventWebhooks,
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  rollups,
  tenants,
} from "../src/db/schema";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

function makeDb() {
  return createDb(env as unknown as import("../src/env").Env);
}

type Db = ReturnType<typeof makeDb>;

const SALT = "0123456789abcdef";

async function seedTenant(db: Db) {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: `Tenant ${tenantId}` });
  return tenantId;
}

async function seedExperiment(db: Db, tenantId: string) {
  const layerId = crypto.randomUUID();
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `Layer ${layerId}`,
    salt: SALT,
  });
  const experimentId = crypto.randomUUID();
  await db.insert(experiments).values({
    id: experimentId,
    tenantId,
    layerId,
    name: `Experiment ${experimentId}`,
    rangeStart: 0,
    rangeEnd: 1000,
    createdBy: crypto.randomUUID(),
  });
  return experimentId;
}

function metricRow(tenantId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: crypto.randomUUID(),
    tenantId,
    name: `metric-${crypto.randomUUID()}`,
    eventName: "checkout_completed",
    aggregation: "rate" as const,
    direction: "higher_better" as const,
    ...overrides,
  };
}

describe("metrics schema", () => {
  it("rejects a duplicate metric name within a tenant", async () => {
    const db = makeDb();
    const tenantId = await seedTenant(db);
    const row = metricRow(tenantId, { name: "checkout-conversion" });

    await db.insert(metricDefinitions).values(row);
    await expect(
      db.insert(metricDefinitions).values({ ...row, id: crypto.randomUUID() }),
    ).rejects.toThrow();

    // The same metric name is allowed in another tenant.
    const otherTenantId = await seedTenant(db);
    await db
      .insert(metricDefinitions)
      .values({ ...row, id: crypto.randomUUID(), tenantId: otherTenantId });

    const rows = await db
      .select()
      .from(metricDefinitions)
      .where(eq(metricDefinitions.name, "checkout-conversion"));
    expect(rows).toHaveLength(2);
  });

  it("allows only one primary metric per experiment", async () => {
    const db = makeDb();
    const tenantId = await seedTenant(db);
    const experimentId = await seedExperiment(db, tenantId);
    const metricId = crypto.randomUUID();
    await db.insert(metricDefinitions).values(
      metricRow(tenantId, { id: metricId, name: "primary-metric" }),
    );
    const secondMetricId = crypto.randomUUID();
    await db.insert(metricDefinitions).values(
      metricRow(tenantId, { id: secondMetricId, name: "secondary-metric" }),
    );

    const primary = {
      id: crypto.randomUUID(),
      experimentId,
      metricId,
      isPrimary: true,
    };
    await db.insert(experimentMetrics).values(primary);

    // A second primary metric for the same experiment violates the partial
    // unique index `exp_metrics_one_primary_idx`.
    await expect(
      db.insert(experimentMetrics).values({
        id: crypto.randomUUID(),
        experimentId,
        metricId: secondMetricId,
        isPrimary: true,
      }),
    ).rejects.toThrow();

    // The index is partial: non-primary metrics are unconstrained.
    await db.insert(experimentMetrics).values({
      id: crypto.randomUUID(),
      experimentId,
      metricId: secondMetricId,
      isPrimary: false,
    });

    const rows = await db
      .select()
      .from(experimentMetrics)
      .where(eq(experimentMetrics.experimentId, experimentId));
    expect(rows).toHaveLength(2);
  });

  it("rejects a duplicate rollup row key", async () => {
    const db = makeDb();
    const tenantId = await seedTenant(db);
    const experimentId = await seedExperiment(db, tenantId);
    const metricId = crypto.randomUUID();
    await db.insert(metricDefinitions).values(
      metricRow(tenantId, { id: metricId, name: "rollup-metric" }),
    );

    const row = {
      id: crypto.randomUUID(),
      experimentId,
      variantKey: "control",
      metricId,
      day: "2026-12-05",
      source: "events",
    };
    await db.insert(rollups).values(row);
    await expect(
      db.insert(rollups).values({ ...row, id: crypto.randomUUID() }),
    ).rejects.toThrow();

    // A different day is a distinct row key.
    await db.insert(rollups).values({
      ...row,
      id: crypto.randomUUID(),
      day: "2026-12-06",
    });

    const rows = await db
      .select()
      .from(rollups)
      .where(eq(rollups.experimentId, experimentId));
    expect(rows).toHaveLength(2);
  });

  it("defaults rollup counts to zero and round-trips real accumulation", async () => {
    const db = makeDb();
    const tenantId = await seedTenant(db);
    const experimentId = await seedExperiment(db, tenantId);
    const metricId = crypto.randomUUID();
    await db.insert(metricDefinitions).values(
      metricRow(tenantId, { id: metricId, name: "accumulation-metric" }),
    );

    const id = crypto.randomUUID();
    await db.insert(rollups).values({
      id,
      experimentId,
      variantKey: "treatment",
      metricId,
      day: "2026-12-05",
      source: "events",
    });

    const inserted = await db
      .select()
      .from(rollups)
      .where(eq(rollups.id, id))
      .get();
    expect(inserted?.numerator).toBe(0);
    expect(inserted?.denominator).toBe(0);

    // REAL columns accept fractional values and can be accumulated in place.
    await db
      .update(rollups)
      .set({ numerator: 1.5, denominator: 4 })
      .where(eq(rollups.id, id));
    await db
      .update(rollups)
      .set({
        numerator: sql`${rollups.numerator} + 0.25`,
        denominator: sql`${rollups.denominator} + 0.5`,
      })
      .where(eq(rollups.id, id));

    const updated = await db
      .select()
      .from(rollups)
      .where(eq(rollups.id, id))
      .get();
    expect(updated?.numerator).toBe(1.75);
    expect(updated?.denominator).toBe(4.5);
  });

  it("rejects a duplicate dedup event id", async () => {
    const db = makeDb();
    const eventId = crypto.randomUUID();

    await db.insert(eventDedup).values({ eventId });
    await expect(db.insert(eventDedup).values({ eventId })).rejects.toThrow();

    const rows = await db
      .select()
      .from(eventDedup)
      .where(eq(eventDedup.eventId, eventId));
    expect(rows).toHaveLength(1);

    // A webhook row is keyed by tenant, one webhook per tenant in this batch.
    const tenantId = await seedTenant(db);
    await db.insert(eventWebhooks).values({ tenantId, url: "https://example.com/hook" });
    await expect(
      db.insert(eventWebhooks).values({ tenantId, url: "https://example.com/other" }),
    ).rejects.toThrow();
  });
});
