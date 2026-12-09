import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configVersions,
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  reportSnapshots,
  rollups,
  users,
  variants,
} from "../src/db/schema";
import {
  DEMO_PASSWORD,
  DEMO_TENANT_ID,
  seedDemo,
} from "../src/demo/seed";
import type { PasswordHasher } from "../src/ports";
import { openTestDb } from "./support/sqlite";

/** Deterministic stand-in for the Workers argon2 hasher. */
const fakePasswords: PasswordHasher = {
  hash: async (password) => `hashed:${password}`,
  verify: async (hash, password) => hash === `hashed:${password}`,
};

async function counts(db: Awaited<ReturnType<typeof openTestDb>>["db"]) {
  return {
    layers: (await db.select().from(layers)).length,
    experiments: (await db.select().from(experiments)).length,
    variants: (await db.select().from(variants)).length,
    metrics: (await db.select().from(metricDefinitions)).length,
    experimentMetrics: (await db.select().from(experimentMetrics)).length,
    configVersions: (await db.select().from(configVersions)).length,
    rollups: (await db.select().from(rollups)).length,
    snapshots: (await db.select().from(reportSnapshots)).length,
  };
}

describe("seedDemo", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Freeze "today" so the 14-day rollup window (and the rerun) is stable.
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("seeds two layers, three experiments and three metrics with rollups and snapshots", async () => {
    const { db, close } = openTestDb();
    try {
      await seedDemo(db, fakePasswords);

      const seeded = await counts(db);
      expect(seeded.layers).toBe(2);
      expect(seeded.experiments).toBe(3);
      expect(seeded.variants).toBe(6);
      expect(seeded.metrics).toBe(3);
      expect(seeded.experimentMetrics).toBe(8);
      // 14 days × 3 metrics × 2 arms × 2 experiments with traffic.
      expect(seeded.rollups).toBe(168);
      expect(seeded.configVersions).toBe(6);
      // One snapshot per experiment, computed through the live report path.
      expect(seeded.snapshots).toBe(3);

      const userRows = await db.select().from(users);
      expect(userRows).toHaveLength(2);
      for (const user of userRows) {
        expect(user.passwordHash).toBe(`hashed:${DEMO_PASSWORD}`);
      }

      const snapshotRows = await db.select().from(reportSnapshots);
      for (const snapshot of snapshotRows) {
        expect(snapshot.payload).toMatchObject({
          experiment_id: expect.any(String),
          variants: expect.any(Array),
        });
        expect(Array.isArray(snapshot.alerts)).toBe(true);
      }

      const tenantExperiments = await db.select().from(experiments);
      expect(
        tenantExperiments.every(
          (experiment) => experiment.tenantId === DEMO_TENANT_ID,
        ),
      ).toBe(true);
    } finally {
      close();
    }
  });

  it("is idempotent when rerun on the same day", async () => {
    const { db, close } = openTestDb();
    try {
      await seedDemo(db, fakePasswords);
      const first = await counts(db);

      await seedDemo(db, fakePasswords);
      const second = await counts(db);

      expect(second).toEqual(first);
    } finally {
      close();
    }
  });
});
