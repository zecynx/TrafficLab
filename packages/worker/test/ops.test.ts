/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, getAction, type Actor } from "../src/actions";
import { createDb } from "../src/db/client";
import { actionBase } from "./support/action-base";
import {
  auditLogs,
  configVersions,
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  reportSnapshots,
  rollups,
  tenants,
  trustPolicies,
  variants,
  type ExperimentStatus,
} from "../src/db/schema";
import type { Env } from "../src/env";

const db = createDb(env as unknown as Env);
const eventsQueue = { send: async () => ({}) } as unknown as Queue;
const base = actionBase(db, eventsQueue);

interface ConclusionDecision {
  type: "rollout" | "rollback" | "extend";
  variant_key?: string;
  reason: string;
}

interface OpsSummary {
  experiments: {
    total: number;
    by_status: Record<ExperimentStatus, number>;
  };
  layers: { total: number };
  events_today: { accepted: number };
  alerts: { active: number };
  recent_conclusions: Array<{
    experiment_id: string;
    name: string;
    concluded_at: string;
    decision: ConclusionDecision;
  }>;
}

const EMPTY_BY_STATUS = {
  draft: 0,
  running: 0,
  paused: 0,
  concluded: 0,
  archived: 0,
} as const;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(reportSnapshots);
  await db.delete(trustPolicies);
  await db.delete(rollups);
  await db.delete(experimentMetrics);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(metricDefinitions);
  await db.delete(tenants);
});

function actor(tenantId: string, role: Actor["role"] = "viewer"): Actor {
  return {
    type: "user",
    userId: `user-${role}`,
    tenantId,
    role,
    authMethod: "session",
  };
}

async function seedTenant(): Promise<string> {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: `Tenant ${tenantId}` });
  return tenantId;
}

async function seedLayer(tenantId: string): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(layers).values({
    id,
    tenantId,
    name: `Layer ${id}`,
    salt: "0123456789abcdef",
  });
  return id;
}

interface ExperimentSeed {
  tenantId: string;
  layerId: string;
  name?: string;
  status?: ExperimentStatus;
  decision?: ConclusionDecision | null;
  createdAt?: Date;
}

async function seedExperiment(seed: ExperimentSeed): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(experiments).values({
    id,
    tenantId: seed.tenantId,
    layerId: seed.layerId,
    name: seed.name ?? `Experiment ${id}`,
    status: seed.status ?? "draft",
    rangeStart: 0,
    rangeEnd: 10_000,
    decision: seed.decision ?? null,
    createdBy: "user-fixture",
    createdAt: seed.createdAt ?? new Date(),
  });
  return id;
}

/**
 * Seed a concluded experiment the same way `experiment.conclude` writes it: the
 * status transition and its decision payload land in a config version whose
 * snapshot carries `status: "concluded"`, and that version's `createdAt` is the
 * conclusion time (experiments has no concluded_at column).
 */
async function seedConclusion(options: {
  tenantId: string;
  layerId: string;
  name: string;
  decision: ConclusionDecision;
  concludedAt: Date;
}): Promise<string> {
  const experimentId = await seedExperiment({
    tenantId: options.tenantId,
    layerId: options.layerId,
    name: options.name,
    status: "concluded",
    decision: options.decision,
    createdAt: new Date(options.concludedAt.getTime() - 3_600_000),
  });

  await db.insert(configVersions).values([
    {
      id: crypto.randomUUID(),
      experimentId,
      version: 1,
      changeSummary: "initial",
      snapshot: { experiment: { id: experimentId, status: "draft", decision: null } },
      createdAt: new Date(options.concludedAt.getTime() - 1_800_000),
    },
    {
      id: crypto.randomUUID(),
      experimentId,
      version: 2,
      changeSummary: `concluded: ${options.decision.type}`,
      snapshot: {
        experiment: {
          id: experimentId,
          status: "concluded",
          decision: options.decision,
        },
      },
      createdAt: options.concludedAt,
    },
  ]);

  return experimentId;
}

async function seedMetric(tenantId: string): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(metricDefinitions).values({
    id,
    tenantId,
    name: `Metric ${id}`,
    eventName: "exposure",
    aggregation: "count",
    direction: "higher_better",
    isGuardrail: false,
  });
  return id;
}

async function addRollup(options: {
  experimentId: string;
  metricId: string;
  variantKey?: string;
  day: string;
  numerator: number;
  denominator: number;
}): Promise<void> {
  await db.insert(rollups).values({
    id: crypto.randomUUID(),
    experimentId: options.experimentId,
    variantKey: options.variantKey ?? "control",
    metricId: options.metricId,
    day: options.day,
    source: "ingest",
    numerator: options.numerator,
    denominator: options.denominator,
  });
}

async function addSnapshot(
  experimentId: string,
  alerts: unknown[],
): Promise<void> {
  await db.insert(reportSnapshots).values({
    id: crypto.randomUUID(),
    experimentId,
    payload: {},
    alerts,
  });
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

const ALERT = { type: "srm_breached", variant_key: null, message: "skew" };

describe("ops.summary", () => {
  it("returns the pinned all-zero shape for an empty tenant", async () => {
    const tenantId = await seedTenant();

    const summary = (await dispatchAction(
      base,
      actor(tenantId),
      "ops.summary",
      {},
    )) as OpsSummary;

    expect(summary).toEqual({
      experiments: { total: 0, by_status: EMPTY_BY_STATUS },
      layers: { total: 0 },
      events_today: { accepted: 0 },
      alerts: { active: 0 },
      recent_conclusions: [],
    });
  });

  it("is a summary-audit action available to every authenticated role", async () => {
    const definition = getAction("ops.summary");
    expect(definition).toMatchObject({
      trustDefault: "auto",
      audit: { entity: "ops", mode: "summary" },
      permission: {
        kind: "role",
        roles: ["tenant_admin", "experimenter", "viewer"],
      },
    });

    const tenantId = await seedTenant();
    for (const role of ["tenant_admin", "experimenter", "viewer"] as const) {
      await dispatchAction(base, actor(tenantId, role), "ops.summary", {});
    }

    const rows = await db.select().from(auditLogs);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.action).toBe("ops.summary");
      expect(row.entity).toBe("ops");
      expect(row.detail).toBeNull();
    }
  });

  it("counts experiments by status and layers in the tenant", async () => {
    const tenantId = await seedTenant();
    const layerId = await seedLayer(tenantId);
    await seedLayer(tenantId);

    await seedExperiment({ tenantId, layerId, status: "running" });
    await seedExperiment({ tenantId, layerId, status: "draft" });
    await seedConclusion({
      tenantId,
      layerId,
      name: "Concluded",
      decision: { type: "rollout", variant_key: "treatment", reason: "lift" },
      concludedAt: new Date("2024-05-01T10:00:00Z"),
    });

    const summary = (await dispatchAction(
      base,
      actor(tenantId),
      "ops.summary",
      {},
    )) as OpsSummary;

    expect(summary.experiments).toEqual({
      total: 3,
      by_status: { ...EMPTY_BY_STATUS, running: 1, draft: 1, concluded: 1 },
    });
    expect(summary.layers).toEqual({ total: 2 });
  });

  it("returns recent conclusions with the decision payload parsed from config versions", async () => {
    const tenantId = await seedTenant();
    const layerId = await seedLayer(tenantId);
    const concludedAt = new Date("2024-05-01T10:00:00Z");
    const experimentId = await seedConclusion({
      tenantId,
      layerId,
      name: "Checkout copy",
      decision: {
        type: "rollout",
        variant_key: "treatment",
        reason: "primary metric +12%",
      },
      concludedAt,
    });

    const summary = (await dispatchAction(
      base,
      actor(tenantId),
      "ops.summary",
      {},
    )) as OpsSummary;

    expect(summary.recent_conclusions).toEqual([
      {
        experiment_id: experimentId,
        name: "Checkout copy",
        concluded_at: concludedAt.toISOString(),
        decision: {
          type: "rollout",
          variant_key: "treatment",
          reason: "primary metric +12%",
        },
      },
    ]);
  });

  it("orders recent conclusions newest-first and caps them at 10", async () => {
    const tenantId = await seedTenant();
    const layerId = await seedLayer(tenantId);
    const baseTime = new Date("2024-05-01T10:00:00Z").getTime();

    for (let index = 0; index < 12; index += 1) {
      await seedConclusion({
        tenantId,
        layerId,
        name: `Conclusion ${String(index).padStart(2, "0")}`,
        decision: { type: "extend", reason: `reason ${index}` },
        concludedAt: new Date(baseTime + index * 60_000),
      });
    }

    const summary = (await dispatchAction(
      base,
      actor(tenantId),
      "ops.summary",
      {},
    )) as OpsSummary;

    expect(summary.recent_conclusions).toHaveLength(10);
    expect(summary.recent_conclusions.map((entry) => entry.name)).toEqual([
      "Conclusion 11",
      "Conclusion 10",
      "Conclusion 09",
      "Conclusion 08",
      "Conclusion 07",
      "Conclusion 06",
      "Conclusion 05",
      "Conclusion 04",
      "Conclusion 03",
      "Conclusion 02",
    ]);
    // An extend decision carries no variant_key at all.
    expect(summary.recent_conclusions[0]!.decision).toEqual({
      type: "extend",
      reason: "reason 11",
    });
    expect("variant_key" in summary.recent_conclusions[0]!.decision).toBe(false);
    expect(summary.experiments.total).toBe(12);
  });

  it("sums today's rollup numerator and denominator as accepted events", async () => {
    const tenantId = await seedTenant();
    const layerId = await seedLayer(tenantId);
    const experimentId = await seedExperiment({
      tenantId,
      layerId,
      status: "running",
    });
    const metricId = await seedMetric(tenantId);

    const today = utcDay(new Date());
    const yesterday = utcDay(new Date(Date.now() - 86_400_000));

    await addRollup({
      experimentId,
      metricId,
      day: today,
      numerator: 120,
      denominator: 1_000,
    });
    await addRollup({
      experimentId,
      metricId,
      variantKey: "treatment",
      day: today,
      numerator: 80,
      denominator: 1_000,
    });
    await addRollup({
      experimentId,
      metricId,
      day: yesterday,
      numerator: 999,
      denominator: 999,
    });

    const summary = (await dispatchAction(
      base,
      actor(tenantId),
      "ops.summary",
      {},
    )) as OpsSummary;

    // Approximate accepted-event count: numerator + denominator of every
    // rollup row recorded for the current UTC day.
    expect(summary.events_today).toEqual({ accepted: 2_200 });
  });

  it("counts experiments whose latest snapshot has active alerts", async () => {
    const tenantId = await seedTenant();
    const layerId = await seedLayer(tenantId);
    const withAlert = await seedExperiment({ tenantId, layerId });
    const withoutAlert = await seedExperiment({ tenantId, layerId });

    await addSnapshot(withAlert, [ALERT]);
    await addSnapshot(withoutAlert, []);

    const summary = (await dispatchAction(
      base,
      actor(tenantId),
      "ops.summary",
      {},
    )) as OpsSummary;

    expect(summary.alerts).toEqual({ active: 1 });
  });

  it("isolates every aggregate to the caller's tenant", async () => {
    const tenantA = await seedTenant();
    const tenantB = await seedTenant();
    const today = utcDay(new Date());

    const layerA = await seedLayer(tenantA);
    const runningA = await seedExperiment({
      tenantId: tenantA,
      layerId: layerA,
      status: "running",
    });
    const concludedA = await seedConclusion({
      tenantId: tenantA,
      layerId: layerA,
      name: "Tenant A conclusion",
      decision: { type: "rollback", reason: "guardrail breach" },
      concludedAt: new Date("2024-05-02T10:00:00Z"),
    });
    const metricA = await seedMetric(tenantA);
    await addRollup({
      experimentId: runningA,
      metricId: metricA,
      day: today,
      numerator: 10,
      denominator: 100,
    });
    await addSnapshot(concludedA, [ALERT]);

    const layerB1 = await seedLayer(tenantB);
    const layerB2 = await seedLayer(tenantB);
    const runningB = await seedExperiment({
      tenantId: tenantB,
      layerId: layerB1,
      status: "running",
    });
    await seedExperiment({ tenantId: tenantB, layerId: layerB1, status: "draft" });
    await seedConclusion({
      tenantId: tenantB,
      layerId: layerB2,
      name: "Tenant B conclusion",
      decision: { type: "rollout", variant_key: "treatment", reason: "lift" },
      concludedAt: new Date("2024-05-03T10:00:00Z"),
    });
    const metricB = await seedMetric(tenantB);
    await addRollup({
      experimentId: runningB,
      metricId: metricB,
      day: today,
      numerator: 50,
      denominator: 500,
    });
    await addSnapshot(runningB, [ALERT]);

    const summary = (await dispatchAction(
      base,
      actor(tenantA),
      "ops.summary",
      {},
    )) as OpsSummary;

    expect(summary.experiments).toEqual({
      total: 2,
      by_status: { ...EMPTY_BY_STATUS, running: 1, concluded: 1 },
    });
    expect(summary.layers).toEqual({ total: 1 });
    expect(summary.events_today).toEqual({ accepted: 110 });
    expect(summary.alerts).toEqual({ active: 1 });
    expect(summary.recent_conclusions).toHaveLength(1);
    expect(summary.recent_conclusions[0]).toMatchObject({
      experiment_id: concludedA,
      name: "Tenant A conclusion",
      decision: { type: "rollback", reason: "guardrail breach" },
    });
  });
});
