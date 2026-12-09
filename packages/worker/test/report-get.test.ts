/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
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
  variants,
  type ExperimentStatus,
  type MetricAggregation,
  type MetricDirection,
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

async function seedTenant(): Promise<string> {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: `Tenant ${tenantId}` });
  return tenantId;
}

interface Scenario {
  tenantId: string;
  experimentId: string;
}

/**
 * A running 50/50 two-arm experiment (range 0..10000) with a single config
 * version. Metrics and rollups are seeded per test.
 */
async function seedBase(
  options: { status?: ExperimentStatus } = {},
): Promise<Scenario> {
  const tenantId = await seedTenant();
  const layerId = crypto.randomUUID();
  const experimentId = crypto.randomUUID();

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
    status: options.status ?? "running",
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

  return { tenantId, experimentId };
}

async function seedMetric(
  tenantId: string,
  options: {
    aggregation?: MetricAggregation;
    direction?: MetricDirection;
    isGuardrail?: boolean;
    denominatorEvent?: string | null;
  } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(metricDefinitions).values({
    id,
    tenantId,
    name: `Metric ${id}`,
    eventName: options.isGuardrail === true ? "error" : "purchase",
    aggregation: options.aggregation ?? "rate",
    denominatorEvent: options.denominatorEvent ?? null,
    valuePath: null,
    direction: options.direction ?? "higher_better",
    isGuardrail: options.isGuardrail ?? false,
  });
  return id;
}

async function attach(
  experimentId: string,
  metricId: string,
  isPrimary: boolean,
  createdAt?: Date,
): Promise<void> {
  await db.insert(experimentMetrics).values({
    id: crypto.randomUUID(),
    experimentId,
    metricId,
    isPrimary,
    ...(createdAt === undefined ? {} : { createdAt }),
  });
}

async function addRollup(
  experimentId: string,
  variantKey: string,
  metricId: string,
  numerator: number,
  denominator: number,
): Promise<void> {
  await db.insert(rollups).values({
    id: crypto.randomUUID(),
    experimentId,
    variantKey,
    metricId,
    day: DAY,
    source: "ingest",
    numerator,
    denominator,
    sumSquares: 0,
  });
}

describe("report.get", () => {
  it("returns live variant metrics matching a hand-computed 50/50 report", async () => {
    const scenario = await seedBase();
    const primaryMetricId = await seedMetric(scenario.tenantId);
    await attach(scenario.experimentId, primaryMetricId, true);

    // 10% vs 12% conversion over 1,000 exposures per arm.
    await addRollup(scenario.experimentId, "control", primaryMetricId, 100, 1_000);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 120, 1_000);

    const report = (await dispatchAction(
      base,
      actor(scenario.tenantId, "experimenter"),
      "report.get",
      { experiment_id: scenario.experimentId },
    )) as any;

    expect(report.experiment_id).toBe(scenario.experimentId);
    expect(report.status).toBe("running");
    expect(report.config_version).toBe(1);
    expect(report.day_range).toEqual({ start: DAY, end: DAY });
    expect(report.primary_metric_id).toBe(primaryMetricId);
    expect(report.computed_at).toEqual(expect.any(String));

    expect(report.variants).toHaveLength(2);
    const control = report.variants.find((variant: any) => variant.key === "control");
    const treatment = report.variants.find(
      (variant: any) => variant.key === "treatment",
    );
    expect(control.is_control).toBe(true);
    expect(treatment.is_control).toBe(false);

    const treatmentMetric = treatment.metrics.find(
      (metric: any) => metric.metric_id === primaryMetricId,
    );
    // Hand calculation: 120/1000 = 0.12; uplift abs = 0.02, rel = 0.2;
    // pooled two-proportion z test → p ≈ 0.1529, so not significant at 5%.
    expect(treatmentMetric).toMatchObject({
      value: 0.12,
      numerator: 120,
      denominator: 1_000,
      significant: false,
    });
    expect(treatmentMetric.uplift_abs).toBeCloseTo(0.02, 10);
    expect(treatmentMetric.uplift_rel).toBeCloseTo(0.2, 10);
    expect(treatmentMetric.p_value).toBeCloseTo(0.1529, 3);

    const controlMetric = control.metrics.find(
      (metric: any) => metric.metric_id === primaryMetricId,
    );
    expect(controlMetric.uplift_abs).toBeNull();
    expect(controlMetric.uplift_rel).toBeNull();
    expect(controlMetric.p_value).toBeNull();

    // The endpoint computes live: it must not depend on (or create) a snapshot.
    const snapshots = await db
      .select()
      .from(reportSnapshots)
      .where(eq(reportSnapshots.experimentId, scenario.experimentId));
    expect(snapshots).toHaveLength(0);
  });

  it("builds the SRM and guardrail blocks from observed exposure", async () => {
    const scenario = await seedBase();
    const primaryMetricId = await seedMetric(scenario.tenantId, {
      direction: "higher_better",
    });
    const guardrailMetricId = await seedMetric(scenario.tenantId, {
      direction: "lower_better",
      isGuardrail: true,
    });
    await attach(scenario.experimentId, primaryMetricId, true);
    await attach(scenario.experimentId, guardrailMetricId, false);

    // Balanced primary (slightly better) and a heavily worsened guardrail.
    await addRollup(scenario.experimentId, "control", primaryMetricId, 100, 1_000);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 120, 1_000);
    await addRollup(scenario.experimentId, "control", guardrailMetricId, 10, 1_000);
    await addRollup(scenario.experimentId, "treatment", guardrailMetricId, 300, 1_000);

    const report = (await dispatchAction(
      base,
      actor(scenario.tenantId, "tenant_admin"),
      "report.get",
      { experiment_id: scenario.experimentId },
    )) as any;

    // SRM observes a single canonical exposure metric (1,000 exposures/arm),
    // never the sum of every attached exposure metric (which would read 2,000).
    expect(report.srm).toMatchObject({
      available: true,
      df: 1,
      breached: false,
      expected: [
        { variant_key: "control", share: 0.5 },
        { variant_key: "treatment", share: 0.5 },
      ],
      observed: [
        { variant_key: "control", count: 1_000 },
        { variant_key: "treatment", count: 1_000 },
      ],
    });

    expect(report.guardrails).toHaveLength(1);
    const guardrail = report.guardrails[0];
    expect(guardrail).toMatchObject({
      metric_id: guardrailMetricId,
      variant_key: "treatment",
      direction: "lower_better",
      breached: true,
    });
    expect(guardrail.p_value).toBeLessThan(0.05);
    expect(guardrail.control_value).toBeCloseTo(0.01, 10);
    expect(guardrail.variant_value).toBeCloseTo(0.3, 10);

    expect(report.alerts).toEqual([
      expect.objectContaining({
        type: "guardrail_breached",
        metric_id: guardrailMetricId,
        variant_key: "treatment",
      }),
    ]);
    // A guardrail breach outranks the (non-significant) primary win.
    expect(report.suggested_conclusion.type).toBe("rollback");
  });

  it("counts a single canonical exposure metric when several are attached", async () => {
    const scenario = await seedBase();
    // The earliest-attached exposure metric is deliberately NOT the primary:
    // SRM must follow attachment order, not the primary flag.
    const earliestMetricId = await seedMetric(scenario.tenantId);
    const primaryMetricId = await seedMetric(scenario.tenantId);
    await attach(
      scenario.experimentId,
      earliestMetricId,
      false,
      new Date("2024-01-01T00:00:00Z"),
    );
    await attach(
      scenario.experimentId,
      primaryMetricId,
      true,
      new Date("2024-01-02T00:00:00Z"),
    );

    // Both are exposure rate metrics but report different denominators. Only
    // the canonical (earliest) one — 1,000/arm — may drive SRM; summing both
    // would read 1,900/arm and inflate the chi-square.
    await addRollup(scenario.experimentId, "control", earliestMetricId, 100, 1_000);
    await addRollup(scenario.experimentId, "treatment", earliestMetricId, 120, 1_000);
    await addRollup(scenario.experimentId, "control", primaryMetricId, 90, 900);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 108, 900);

    const report = (await dispatchAction(
      base,
      actor(scenario.tenantId, "experimenter"),
      "report.get",
      { experiment_id: scenario.experimentId },
    )) as any;

    expect(report.srm).toMatchObject({
      available: true,
      breached: false,
      observed: [
        { variant_key: "control", count: 1_000 },
        { variant_key: "treatment", count: 1_000 },
      ],
    });
  });

  it("suggests a rollout for a significant primary win", async () => {
    const scenario = await seedBase();
    const primaryMetricId = await seedMetric(scenario.tenantId);
    await attach(scenario.experimentId, primaryMetricId, true);

    // 10% vs 20% conversion over 1,000 exposures per arm: highly significant.
    await addRollup(scenario.experimentId, "control", primaryMetricId, 100, 1_000);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 200, 1_000);

    const report = (await dispatchAction(
      base,
      actor(scenario.tenantId, "experimenter"),
      "report.get",
      { experiment_id: scenario.experimentId },
    )) as any;

    expect(report.srm.breached).toBe(false);
    expect(report.suggested_conclusion.type).toBe("rollout");
    expect(report.suggested_conclusion.variant_key).toBe("treatment");
    expect(report.suggested_conclusion.text).toContain("treatment");
  });

  it("tests count metrics as Poisson rates when values exceed 1", async () => {
    const scenario = await seedBase();
    const primaryMetricId = await seedMetric(scenario.tenantId, {
      aggregation: "count",
    });
    await attach(scenario.experimentId, primaryMetricId, true);

    // 人均次数 can be > 1: 2.0 vs 2.4 events per exposure over 1,000 exposures.
    // The old pooled-proportion test degenerates here (pooled > 1), so this
    // pins the Poisson rate comparison z = (v1−v2)/sqrt(v1/n1+v2/n2).
    await addRollup(scenario.experimentId, "control", primaryMetricId, 2_000, 1_000);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 2_400, 1_000);

    const report = (await dispatchAction(
      base,
      actor(scenario.tenantId, "experimenter"),
      "report.get",
      { experiment_id: scenario.experimentId },
    )) as any;

    const treatment = report.variants.find((variant: any) => variant.key === "treatment");
    const metric = treatment.metrics.find(
      (entry: any) => entry.metric_id === primaryMetricId,
    );
    expect(metric).toMatchObject({
      aggregation: "count",
      value: 2.4,
      numerator: 2_400,
      denominator: 1_000,
      significant: true,
    });
    expect(metric.p_value).toBeCloseTo(1.6372965205846413e-9, 12);
  });

  it("reports rate significance as null when a value exceeds 1", async () => {
    const scenario = await seedBase();
    const primaryMetricId = await seedMetric(scenario.tenantId);
    await attach(scenario.experimentId, primaryMetricId, true);

    // A rate is a proportion; 1.2 is not a valid rate, so the comparison must
    // be untestable instead of producing a misleading pooled z statistic.
    await addRollup(scenario.experimentId, "control", primaryMetricId, 500, 1_000);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 1_200, 1_000);

    const report = (await dispatchAction(
      base,
      actor(scenario.tenantId, "experimenter"),
      "report.get",
      { experiment_id: scenario.experimentId },
    )) as any;

    const treatment = report.variants.find((variant: any) => variant.key === "treatment");
    const metric = treatment.metrics.find(
      (entry: any) => entry.metric_id === primaryMetricId,
    );
    expect(metric.value).toBeCloseTo(1.2, 10);
    expect(metric.p_value).toBeNull();
    expect(metric.significant).toBe(false);
  });

  it("reports rate significance as null when the pooled rate is at a boundary", async () => {
    const scenario = await seedBase();
    const primaryMetricId = await seedMetric(scenario.tenantId);
    await attach(scenario.experimentId, primaryMetricId, true);

    // Both arms at 100%: pooled SE = 0, so there is no z statistic. This must
    // be null (untestable), not p = 1 ("not significant").
    await addRollup(scenario.experimentId, "control", primaryMetricId, 1_000, 1_000);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 1_000, 1_000);

    const report = (await dispatchAction(
      base,
      actor(scenario.tenantId, "experimenter"),
      "report.get",
      { experiment_id: scenario.experimentId },
    )) as any;

    const treatment = report.variants.find((variant: any) => variant.key === "treatment");
    const metric = treatment.metrics.find(
      (entry: any) => entry.metric_id === primaryMetricId,
    );
    expect(metric.p_value).toBeNull();
    expect(metric.significant).toBe(false);
  });

  it("annotates config_version with the current maximum version", async () => {
    const scenario = await seedBase();
    const primaryMetricId = await seedMetric(scenario.tenantId);
    await attach(scenario.experimentId, primaryMetricId, true);
    await addRollup(scenario.experimentId, "control", primaryMetricId, 100, 1_000);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 120, 1_000);

    // Version 1 exists from seedBase; 3 is the current maximum.
    for (const version of [2, 3]) {
      await db.insert(configVersions).values({
        id: crypto.randomUUID(),
        experimentId: scenario.experimentId,
        version,
        changeSummary: `version ${version}`,
        snapshot: {},
        createdAt: new Date(),
      });
    }

    const report = (await dispatchAction(
      base,
      actor(scenario.tenantId, "viewer"),
      "report.get",
      { experiment_id: scenario.experimentId },
    )) as any;

    expect(report.config_version).toBe(3);
  });

  it("rejects an experiment with no attached metrics as 400 no_metrics", async () => {
    const scenario = await seedBase();

    await expect(
      dispatchAction(base, actor(scenario.tenantId, "tenant_admin"), "report.get", {
        experiment_id: scenario.experimentId,
      }),
    ).rejects.toMatchObject({ status: 400, code: "no_metrics" });
  });

  it("rejects an empty experiment id as 400 invalid_params", async () => {
    const scenario = await seedBase();

    await expect(
      dispatchAction(base, actor(scenario.tenantId, "tenant_admin"), "report.get", {
        experiment_id: "",
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });

  it("returns 404 for an unknown or cross-tenant experiment", async () => {
    const scenario = await seedBase();
    const otherTenantId = await seedTenant();
    const otherActor = actor(otherTenantId, "tenant_admin");

    await expect(
      dispatchAction(base, otherActor, "report.get", {
        experiment_id: scenario.experimentId,
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    await expect(
      dispatchAction(base, actor(scenario.tenantId, "tenant_admin"), "report.get", {
        experiment_id: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("is readable by a viewer and records a summary audit row", async () => {
    const scenario = await seedBase();
    const primaryMetricId = await seedMetric(scenario.tenantId);
    await attach(scenario.experimentId, primaryMetricId, true);
    await addRollup(scenario.experimentId, "control", primaryMetricId, 100, 1_000);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 120, 1_000);

    const report = (await dispatchAction(
      base,
      actor(scenario.tenantId, "viewer"),
      "report.get",
      { experiment_id: scenario.experimentId },
    )) as any;

    expect(report.experiment_id).toBe(scenario.experimentId);

    const rows = await db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.tenantId, scenario.tenantId),
          eq(auditLogs.action, "report.get"),
        ),
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entity: "report", detail: null });
  });
});
