/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client";
import {
  configVersions,
  experiments,
  layers,
  tenants,
  variants,
} from "../src/db/schema";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

function makeDb() {
  return createDb(env as unknown as import("../src/env").Env);
}

type Db = ReturnType<typeof makeDb>;

const SALT = "0123456789abcdef";

async function seedLayer(db: Db) {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: `Tenant ${tenantId}` });
  const layerId = crypto.randomUUID();
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `Layer ${layerId}`,
    salt: SALT,
  });
  return { tenantId, layerId };
}

async function seedExperiment(db: Db, tenantId: string, layerId: string) {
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
  return { experimentId };
}

describe("bucketing schema", () => {
  it("rejects a duplicate layer name within a tenant", async () => {
    const db = makeDb();
    const tenantId = crypto.randomUUID();
    await db.insert(tenants).values({ id: tenantId, name: "Tenant" });
    const row = {
      id: crypto.randomUUID(),
      tenantId,
      name: "checkout",
      salt: SALT,
    };

    await db.insert(layers).values(row);
    await expect(
      db.insert(layers).values({ ...row, id: crypto.randomUUID() }),
    ).rejects.toThrow();
  });

  it("allows the same layer name in another tenant", async () => {
    const db = makeDb();
    const [a, b] = await Promise.all([seedLayer(db), seedLayer(db)]);
    const name = "shared-name";

    await db.insert(layers).values({ id: crypto.randomUUID(), tenantId: a.tenantId, name, salt: SALT });
    await db.insert(layers).values({ id: crypto.randomUUID(), tenantId: b.tenantId, name, salt: SALT });

    const rows = await db.select().from(layers).where(eq(layers.name, name));
    expect(rows).toHaveLength(2);
  });

  it("allows only one control variant per experiment", async () => {
    const db = makeDb();
    const { tenantId, layerId } = await seedLayer(db);
    const { experimentId } = await seedExperiment(db, tenantId, layerId);

    const control = {
      id: crypto.randomUUID(),
      experimentId,
      key: "control",
      name: "Control",
      payload: { theme: "light" },
      subStart: 0,
      subEnd: 500,
      isControl: true,
    };
    await db.insert(variants).values(control);

    await expect(
      db.insert(variants).values({
        ...control,
        id: crypto.randomUUID(),
        key: "control-2",
      }),
    ).rejects.toThrow();

    // The index is partial: more non-control variants are fine.
    await db.insert(variants).values({
      ...control,
      id: crypto.randomUUID(),
      key: "treatment",
      isControl: false,
      subStart: 500,
      subEnd: 1000,
    });

    const rows = await db
      .select()
      .from(variants)
      .where(eq(variants.experimentId, experimentId));
    expect(rows).toHaveLength(2);
  });

  it("rejects a duplicate (experiment, version) config version", async () => {
    const db = makeDb();
    const { tenantId, layerId } = await seedLayer(db);
    const { experimentId } = await seedExperiment(db, tenantId, layerId);
    const version = {
      id: crypto.randomUUID(),
      experimentId,
      version: 1,
      changeSummary: "initial",
      snapshot: { experiment: { id: experimentId }, variants: [] },
    };

    await db.insert(configVersions).values(version);
    await expect(
      db.insert(configVersions).values({ ...version, id: crypto.randomUUID() }),
    ).rejects.toThrow();

    // A different version number is allowed.
    await db
      .insert(configVersions)
      .values({ ...version, id: crypto.randomUUID(), version: 2 });

    const rows = await db
      .select()
      .from(configVersions)
      .where(eq(configVersions.experimentId, experimentId));
    expect(rows).toHaveLength(2);
  });

  it("round-trips integer range fields as numbers", async () => {
    const db = makeDb();
    const { tenantId, layerId } = await seedLayer(db);
    const experimentId = crypto.randomUUID();

    await db.insert(experiments).values({
      id: experimentId,
      tenantId,
      layerId,
      name: "Range experiment",
      rangeStart: 1234,
      rangeEnd: 5678,
      createdBy: crypto.randomUUID(),
    });
    await db.insert(variants).values({
      id: crypto.randomUUID(),
      experimentId,
      key: "control",
      name: "Control",
      payload: { theme: "light" },
      subStart: 1234,
      subEnd: 3000,
      isControl: true,
    });

    const experiment = await db
      .select()
      .from(experiments)
      .where(eq(experiments.id, experimentId))
      .get();
    expect(experiment?.rangeStart).toBe(1234);
    expect(experiment?.rangeEnd).toBe(5678);
    expect(experiment?.status).toBe("draft");
    expect(experiment?.unallocated).toBe("control");

    const variant = await db
      .select()
      .from(variants)
      .where(eq(variants.experimentId, experimentId))
      .get();
    expect(variant?.subStart).toBe(1234);
    expect(variant?.subEnd).toBe(3000);
    expect(variant?.isControl).toBe(true);
    expect(variant?.payload).toEqual({ theme: "light" });
  });
});
