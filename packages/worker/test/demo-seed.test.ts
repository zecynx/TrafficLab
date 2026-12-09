/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { coreConfigFromEnv } from "../src/adapters/core-config";
import { hashPassword, verifyPassword } from "../src/auth/crypto";
import { handleDemoReset } from "../src/cron/demo-reset";
import { createDb } from "../src/db/client";
import { actionBase } from "./support/action-base";
import {
  auditLogs,
  configVersions,
  dimensionSets,
  experimentMetrics,
  experiments,
  layers,
  memberships,
  metricDefinitions,
  reportSnapshots,
  rollupFacts,
  rollups,
  tenants,
  users,
  variants,
} from "../src/db/schema";
import {
  DEMO_ADMIN_EMAIL,
  DEMO_EXPERIMENTER_EMAIL,
} from "../src/demo/gate";
import {
  DEMO_ADMIN_USER_ID,
  DEMO_CTR_METRIC_ID,
  DEMO_PASSWORD,
  DEMO_RUNNING_EXPERIMENT_ID,
  DEMO_TENANT_ID,
  seedDemo,
} from "../src/demo/seed";
import type { Env } from "../src/env";
import worker from "../src/index";

const testEnv = env as unknown as Env;
const demoEnv = { ...testEnv, DEMO_MODE: "true" } as Env;
const db = createDb(testEnv);
const eventsQueue = { send: async () => ({}) } as unknown as Queue;
const base = actionBase(db, eventsQueue);

const DEMO_RESET_CRON = "17 3 * * *";
const passwords = { hash: hashPassword, verify: verifyPassword };

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(reportSnapshots);
  await db.delete(rollups);
  await db.delete(rollupFacts);
  await db.delete(dimensionSets);
  await db.delete(experimentMetrics);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(metricDefinitions);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
});

function demoActor(): Actor {
  return {
    type: "user",
    userId: DEMO_ADMIN_USER_ID,
    tenantId: DEMO_TENANT_ID,
    role: "tenant_admin",
    authMethod: "session",
  };
}

async function demoExperiments() {
  return db
    .select()
    .from(experiments)
    .where(eq(experiments.tenantId, DEMO_TENANT_ID));
}

async function tableCounts() {
  return {
    tenants: (await db.select().from(tenants)).length,
    users: (await db.select().from(users)).length,
    memberships: (await db.select().from(memberships)).length,
    layers: (await db.select().from(layers)).length,
    experiments: (await db.select().from(experiments)).length,
    variants: (await db.select().from(variants)).length,
    configVersions: (await db.select().from(configVersions)).length,
    metricDefinitions: (await db.select().from(metricDefinitions)).length,
    experimentMetrics: (await db.select().from(experimentMetrics)).length,
    rollups: (await db.select().from(rollups)).length,
    reportSnapshots: (await db.select().from(reportSnapshots)).length,
  };
}

describe("seedDemo", () => {
  it("seeds the pinned scenario: two layers, three experiments, the metric group", async () => {
    await seedDemo(db, passwords);

    const tenantRows = await db
      .select()
      .from(tenants)
      .where(eq(tenants.id, DEMO_TENANT_ID));
    expect(tenantRows).toHaveLength(1);

    const userRows = await db.select().from(users);
    expect(userRows.map((row) => row.email).sort()).toEqual(
      [DEMO_ADMIN_EMAIL, DEMO_EXPERIMENTER_EMAIL].sort(),
    );
    const admin = userRows.find((row) => row.email === DEMO_ADMIN_EMAIL);
    expect(admin).toBeDefined();
    expect(await verifyPassword(admin!.passwordHash, DEMO_PASSWORD)).toBe(true);

    const membershipRows = await db
      .select()
      .from(memberships)
      .where(eq(memberships.tenantId, DEMO_TENANT_ID));
    expect(membershipRows).toHaveLength(2);
    expect(membershipRows.map((row) => row.role).sort()).toEqual([
      "experimenter",
      "tenant_admin",
    ]);

    const layerRows = await db
      .select()
      .from(layers)
      .where(eq(layers.tenantId, DEMO_TENANT_ID));
    expect(layerRows).toHaveLength(2);
    expect(layerRows.map((row) => row.name)).toEqual(
      expect.arrayContaining(["搜索排序", "页面 UI"]),
    );

    const experimentRows = await demoExperiments();
    expect(experimentRows).toHaveLength(3);
    expect(experimentRows.map((row) => row.status).sort()).toEqual([
      "concluded",
      "draft",
      "running",
    ]);
    const concluded = experimentRows.find((row) => row.status === "concluded");
    expect(concluded?.decision).toMatchObject({
      type: "rollout",
      variant_key: "treatment",
    });
    const concludedVersions = await db
      .select()
      .from(configVersions)
      .where(eq(configVersions.experimentId, concluded!.id));
    expect(
      concludedVersions.some(
        (version) =>
          (version.snapshot as any)?.experiment?.status === "concluded",
      ),
    ).toBe(true);

    // The conclusion is visible through the operational overview too.
    const summary = (await dispatchAction(
      base,
      demoActor(),
      "ops.summary",
      {},
    )) as any;
    expect(summary.recent_conclusions).toHaveLength(1);
    expect(summary.recent_conclusions[0]).toMatchObject({
      experiment_id: concluded!.id,
      decision: { type: "rollout", variant_key: "treatment" },
    });

    const metricRows = await db
      .select()
      .from(metricDefinitions)
      .where(eq(metricDefinitions.tenantId, DEMO_TENANT_ID));
    expect(metricRows).toHaveLength(3);
    expect(metricRows.map((row) => row.name)).toEqual(
      expect.arrayContaining(["CTR", "人均点击", "退出率"]),
    );
    expect(metricRows.find((row) => row.name === "CTR")).toMatchObject({
      aggregation: "rate",
    });
    expect(metricRows.find((row) => row.name === "人均点击")).toMatchObject({
      aggregation: "count",
    });
    expect(metricRows.find((row) => row.name === "退出率")).toMatchObject({
      aggregation: "rate",
      direction: "lower_better",
      isGuardrail: true,
    });

    // The running and concluded experiments each carry a full 14-day history.
    const rollupRows = await db.select().from(rollups);
    const running = experimentRows.find((row) => row.status === "running");
    const runningDays = new Set(
      rollupRows
        .filter((row) => row.experimentId === running!.id)
        .map((row) => row.day),
    );
    expect(runningDays.size).toBe(14);
    const concludedDays = new Set(
      rollupRows
        .filter((row) => row.experimentId === concluded!.id)
        .map((row) => row.day),
    );
    expect(concludedDays.size).toBe(14);
    // 2 arms × 3 metrics × 14 days for each experiment with history.
    expect(rollupRows).toHaveLength(2 * 2 * 3 * 14);
  });

  it("produces a live report with significant primary uplift and a rollout suggestion", async () => {
    await seedDemo(db, passwords);

    const experimentRows = await demoExperiments();
    const running = experimentRows.find((row) => row.status === "running");
    expect(running).toBeDefined();

    const report = (await dispatchAction(
      base,
      demoActor(),
      "report.get",
      { experiment_id: running!.id },
    )) as any;

    expect(report.primary_metric_id).not.toBeNull();
    const [primaryMetric] = await db
      .select()
      .from(metricDefinitions)
      .where(eq(metricDefinitions.id, report.primary_metric_id));
    expect(primaryMetric?.name).toBe("CTR");

    const treatment = report.variants.find(
      (variant: any) => variant.key === "treatment",
    );
    expect(treatment).toBeDefined();
    const primary = treatment.metrics.find(
      (metric: any) => metric.metric_id === report.primary_metric_id,
    );
    expect(primary.p_value).not.toBeNull();
    expect(primary.p_value).toBeLessThan(0.05);
    expect(primary.significant).toBe(true);
    expect(primary.uplift_rel).toBeGreaterThan(0);

    // Balanced arms keep SRM available and unbreached; the guardrail stays
    // clean so the primary win is the verdict.
    expect(report.srm.available).toBe(true);
    expect(report.srm.breached).toBe(false);
    expect(report.alerts).toEqual([]);
    expect(report.suggested_conclusion.type).toBe("rollout");
    expect(report.suggested_conclusion.type).not.toBe("extend");
    expect(report.suggested_conclusion.variant_key).toBe("treatment");
  });

  it("persists one report snapshot per seeded experiment", async () => {
    await seedDemo(db, passwords);

    const experimentRows = await demoExperiments();
    const snapshotRows = await db.select().from(reportSnapshots);
    expect(snapshotRows).toHaveLength(experimentRows.length);

    const snapshotIds = new Set(
      snapshotRows.map((snapshot) => snapshot.experimentId),
    );
    for (const experiment of experimentRows) {
      expect(snapshotIds.has(experiment.id)).toBe(true);
    }
  });
});

describe("handleDemoReset", () => {
  it("wipes visitor-created demo rows and reseeds idempotently", async () => {
    await seedDemo(db, passwords);
    const countsBefore = await tableCounts();

    // A visitor creates their own layer and experiment inside the demo tenant.
    await db.insert(layers).values({
      id: "visitor-demo-layer",
      tenantId: DEMO_TENANT_ID,
      name: "访客层",
      salt: "0123456789abcdef",
    });
    await db.insert(experiments).values({
      id: "visitor-demo-experiment",
      tenantId: DEMO_TENANT_ID,
      layerId: "visitor-demo-layer",
      name: "访客实验",
      status: "draft",
      rangeStart: 0,
      rangeEnd: 1_000,
      createdBy: "visitor",
    });

    await handleDemoReset(db, passwords, coreConfigFromEnv(demoEnv));

    expect(
      await db
        .select()
        .from(layers)
        .where(eq(layers.id, "visitor-demo-layer")),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(experiments)
        .where(eq(experiments.id, "visitor-demo-experiment")),
    ).toHaveLength(0);
    expect(await tableCounts()).toEqual(countsBefore);

    // Re-running the reset produces exactly the same row counts.
    await handleDemoReset(db, passwords, coreConfigFromEnv(demoEnv));
    expect(await tableCounts()).toEqual(countsBefore);
  });

  it("wipes dimensional facts for demo experiments before reseeding", async () => {
    await seedDemo(db, passwords);

    await db.insert(dimensionSets).values({
      id: "__all__",
      dimensionsJson: "{}",
      device: "__all__",
      market: "__all__",
      categoryL1: "__all__",
      intentType: "__all__",
    });
    await db.insert(rollupFacts).values({
      id: "demo-fact-reset",
      experimentId: DEMO_RUNNING_EXPERIMENT_ID,
      variantKey: "control",
      metricId: DEMO_CTR_METRIC_ID,
      day: "2026-12-08",
      source: "ingest",
      dimensionSetId: "__all__",
      numerator: 1,
      denominator: 10,
      eventCount: 10,
      exposureCount: 10,
      triggeredCount: 0,
    });

    // Without the fact delete this throws the `rollup_facts` FK violation.
    await handleDemoReset(db, passwords, coreConfigFromEnv(demoEnv));

    expect(await db.select({ id: rollupFacts.id }).from(rollupFacts)).toEqual([]);
    expect(await demoExperiments()).toHaveLength(3);
  });

  it("never touches another tenant's data", async () => {
    await db.insert(tenants).values({ id: "tenant-b", name: "Tenant B" });
    await db.insert(users).values({
      id: "user-b",
      email: "user-b@example.com",
      name: "User B",
      passwordHash: "not-used",
    });
    await db.insert(memberships).values({
      id: "membership-b",
      userId: "user-b",
      tenantId: "tenant-b",
      role: "tenant_admin",
    });
    await db.insert(layers).values({
      id: "layer-b",
      tenantId: "tenant-b",
      name: "B 层",
      salt: "0123456789abcdef",
    });
    await db.insert(metricDefinitions).values({
      id: "metric-b",
      tenantId: "tenant-b",
      name: "B 指标",
      eventName: "click",
      aggregation: "rate",
      direction: "higher_better",
    });
    await db.insert(experiments).values({
      id: "experiment-b",
      tenantId: "tenant-b",
      layerId: "layer-b",
      name: "B 实验",
      status: "draft",
      rangeStart: 0,
      rangeEnd: 1_000,
      createdBy: "user-b",
    });

    await seedDemo(db, passwords);
    await handleDemoReset(db, passwords, coreConfigFromEnv(demoEnv));

    expect(
      await db.select().from(tenants).where(eq(tenants.id, "tenant-b")),
    ).toHaveLength(1);
    expect(
      await db.select().from(users).where(eq(users.id, "user-b")),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(memberships)
        .where(eq(memberships.tenantId, "tenant-b")),
    ).toHaveLength(1);
    expect(
      await db.select().from(layers).where(eq(layers.tenantId, "tenant-b")),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(metricDefinitions)
        .where(eq(metricDefinitions.tenantId, "tenant-b")),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(experiments)
        .where(eq(experiments.tenantId, "tenant-b")),
    ).toHaveLength(1);
  });

  it("runs from the worker's daily cron only in demo mode", async () => {
    const controller = {
      scheduledTime: Date.now(),
      cron: DEMO_RESET_CRON,
      noRetry() {},
    } as unknown as ScheduledController;

    // Non-demo deployment: the cron is inert.
    const plainPending: Promise<unknown>[] = [];
    const plainCtx = {
      waitUntil(promise: Promise<unknown>) {
        plainPending.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    worker.scheduled(controller, testEnv, plainCtx);
    expect(plainPending).toHaveLength(1);
    await Promise.all(plainPending);
    expect(await db.select().from(experiments)).toHaveLength(0);

    // Demo deployment: the cron reseeds the demo tenant.
    const demoPending: Promise<unknown>[] = [];
    const demoCtx = {
      waitUntil(promise: Promise<unknown>) {
        demoPending.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    worker.scheduled(controller, demoEnv, demoCtx);
    expect(demoPending).toHaveLength(1);
    await Promise.all(demoPending);

    expect(await demoExperiments()).toHaveLength(3);
  });
});
