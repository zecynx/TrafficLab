/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { createDb } from "../src/db/client";
import { actionBase } from "./support/action-base";
import {
  auditLogs,
  configVersions,
  experimentLinks,
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  qjRounds,
  reportSnapshots,
  rollups,
  tenants,
  variants,
  type QjRoundStatus,
} from "../src/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const eventsQueue = { send: async () => ({}) } as unknown as Queue;
const base = actionBase(db, eventsQueue);

const DAY = "2024-01-15";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(reportSnapshots);
  await db.delete(rollups);
  await db.delete(experimentMetrics);
  await db.delete(qjRounds);
  await db.delete(experimentLinks);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(metricDefinitions);
  await db.delete(tenants);
});

function actor(tenantId: string, role: Actor["role"]): Actor {
  return {
    type: "user",
    userId: `user-${role}`,
    tenantId,
    role,
    authMethod: "session",
  };
}

/**
 * A running 50/50 experiment with one primary exposure metric and a 10% vs 12%
 * result, so `report.get` has a normal stats payload to leave untouched.
 */
async function seedExperiment(): Promise<{
  tenantId: string;
  experimentId: string;
  metricId: string;
}> {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: `Tenant ${tenantId}` });

  const layerId = crypto.randomUUID();
  const experimentId = crypto.randomUUID();
  const metricId = crypto.randomUUID();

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
  await db.insert(variants).values([
    {
      id: crypto.randomUUID(),
      experimentId,
      key: "control",
      name: "control",
      payload: {},
      subStart: 0,
      subEnd: 5_000,
      isControl: true,
    },
    {
      id: crypto.randomUUID(),
      experimentId,
      key: "treatment",
      name: "treatment",
      payload: {},
      subStart: 5_000,
      subEnd: 10_000,
      isControl: false,
    },
  ]);
  await db.insert(configVersions).values({
    id: crypto.randomUUID(),
    experimentId,
    version: 1,
    changeSummary: "initial",
    snapshot: {},
    createdAt: new Date(),
  });
  await db.insert(metricDefinitions).values({
    id: metricId,
    tenantId,
    name: "Purchase",
    eventName: "purchase",
    aggregation: "rate",
    denominatorEvent: null,
    valuePath: null,
    direction: "higher_better",
    isGuardrail: false,
  });
  await db.insert(experimentMetrics).values({
    id: crypto.randomUUID(),
    experimentId,
    metricId,
    isPrimary: true,
  });
  await db.insert(rollups).values([
    {
      id: crypto.randomUUID(),
      experimentId,
      variantKey: "control",
      metricId,
      day: DAY,
      source: "ingest",
      numerator: 100,
      denominator: 1_000,
      sumSquares: 0,
    },
    {
      id: crypto.randomUUID(),
      experimentId,
      variantKey: "treatment",
      metricId,
      day: DAY,
      source: "ingest",
      numerator: 120,
      denominator: 1_000,
      sumSquares: 0,
    },
  ]);

  return { tenantId, experimentId, metricId };
}

async function setLinks(
  experimentId: string,
  options: { qj?: boolean; sb?: boolean },
): Promise<void> {
  await db.insert(experimentLinks).values({
    experimentId,
    qjEnabled: options.qj ?? false,
    qjQueriesCsv: options.qj === true ? "text\nred shoes\n" : null,
    sbEnabled: options.sb ?? false,
  });
}

interface RoundSeed {
  variantKey: string;
  batch?: number;
  status: QjRoundStatus;
  metrics?: Record<string, unknown> | null;
  error?: string | null;
}

async function addRound(
  experimentId: string,
  round: RoundSeed,
): Promise<void> {
  await db.insert(qjRounds).values({
    id: crypto.randomUUID(),
    experimentId,
    variantKey: round.variantKey,
    batch: round.batch ?? 1,
    qjRoundId: `round-${crypto.randomUUID()}`,
    qjProjectId: "proj-1",
    status: round.status,
    metrics: round.metrics ?? null,
    error: round.error ?? null,
  });
}

async function getReport(
  tenantId: string,
  experimentId: string,
): Promise<any> {
  return dispatchAction(
    base,
    actor(tenantId, "experimenter"),
    "report.get",
    { experiment_id: experimentId },
  );
}

describe("report.get link blocks", () => {
  it("surfaces the latest batch's qj rounds with status, NDCG@10, and error", async () => {
    const scenario = await seedExperiment();
    await setLinks(scenario.experimentId, { qj: true });

    // A stale earlier batch must not leak into the report.
    await addRound(scenario.experimentId, {
      variantKey: "control",
      batch: 1,
      status: "done",
      metrics: { overall: { ndcg: { "10": 0.5 } } },
    });
    await addRound(scenario.experimentId, {
      variantKey: "control",
      batch: 2,
      status: "done",
      metrics: { overall: { ndcg: { "10": 0.83 } } },
    });
    await addRound(scenario.experimentId, {
      variantKey: "treatment",
      batch: 2,
      status: "rating",
      error: "QueryJudge could not be reached",
    });

    const report = await getReport(scenario.tenantId, scenario.experimentId);

    expect(report.qj).toEqual({
      enabled: true,
      batch: 2,
      variants: [
        {
          variant_key: "control",
          round_status: "done",
          ndcg: { "10": 0.83 },
          error: null,
        },
        {
          variant_key: "treatment",
          round_status: "rating",
          ndcg: { "10": null },
          error: "QueryJudge could not be reached",
        },
      ],
    });
    expect(report.sb).toBeNull();
  });

  it("returns an enabled qj block without a batch when nothing was launched", async () => {
    const scenario = await seedExperiment();
    await setLinks(scenario.experimentId, { qj: true });

    const report = await getReport(scenario.tenantId, scenario.experimentId);

    expect(report.qj).toEqual({ enabled: true, variants: [] });
    expect(report.qj).not.toHaveProperty("batch");
    expect(report.sb).toBeNull();
  });

  it("returns null link blocks when the experiment has no link row or both are disabled", async () => {
    const scenario = await seedExperiment();

    const unconfigured = await getReport(
      scenario.tenantId,
      scenario.experimentId,
    );
    expect(unconfigured.qj).toBeNull();
    expect(unconfigured.sb).toBeNull();

    await setLinks(scenario.experimentId, { qj: false, sb: false });
    // Disabling must hide leftover tracking rows rather than leaking them.
    await addRound(scenario.experimentId, {
      variantKey: "control",
      status: "done",
      metrics: { overall: { ndcg: { "10": 0.83 } } },
    });

    const disabled = await getReport(
      scenario.tenantId,
      scenario.experimentId,
    );
    expect(disabled.qj).toBeNull();
    expect(disabled.sb).toBeNull();
  });

  it("degrades the sb block to the pinned contract even when enabled", async () => {
    const scenario = await seedExperiment();
    await setLinks(scenario.experimentId, { sb: true });

    const report = await getReport(scenario.tenantId, scenario.experimentId);

    expect(report.qj).toBeNull();
    expect(report.sb).toEqual({
      enabled: false,
      reason: "caseloop_pending_variant_tag",
    });
  });

  it("leaves the existing report payload unchanged when link blocks are present", async () => {
    const scenario = await seedExperiment();
    await setLinks(scenario.experimentId, { qj: true, sb: true });

    const report = await getReport(scenario.tenantId, scenario.experimentId);

    expect(report.experiment_id).toBe(scenario.experimentId);
    expect(report.status).toBe("running");
    expect(report.config_version).toBe(1);
    expect(report.day_range).toEqual({ start: DAY, end: DAY });
    expect(report.primary_metric_id).toBe(scenario.metricId);
    expect(report.computed_at).toEqual(expect.any(String));

    expect(report.variants).toHaveLength(2);
    const treatment = report.variants.find(
      (variant: any) => variant.key === "treatment",
    );
    expect(treatment.is_control).toBe(false);
    expect(
      treatment.metrics.find(
        (metric: any) => metric.metric_id === scenario.metricId,
      ),
    ).toMatchObject({
      value: 0.12,
      numerator: 120,
      denominator: 1_000,
    });

    expect(report.srm).toMatchObject({ available: true, breached: false });
    expect(report.guardrails).toEqual([]);
    expect(report.alerts).toEqual([]);
    expect(report.suggested_conclusion.type).toBe("extend");
  });
});
