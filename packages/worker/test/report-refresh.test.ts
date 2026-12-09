/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { DEFAULT_TRUST_POLICIES } from "../src/actions/report";
import { handleScheduledReportRefresh } from "../src/cron/report-refresh";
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
  await db.delete(auditLogs);
});

afterEach(() => {
  vi.restoreAllMocks();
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

interface ScenarioOptions {
  tenantId?: string;
  status?: ExperimentStatus;
  skewed?: boolean;
  zeroWidthVariant?: boolean;
  /** Set both rate metrics' denominator event explicitly to "exposure". */
  explicitExposure?: boolean;
}

interface Scenario {
  tenantId: string;
  experimentId: string;
  primaryMetricId: string;
  guardrailMetricId: string;
}

async function seedMetric(
  tenantId: string,
  options: {
    aggregation: MetricAggregation;
    direction: MetricDirection;
    isGuardrail: boolean;
    denominatorEvent: string | null;
  },
): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(metricDefinitions).values({
    id,
    tenantId,
    name: `Metric ${id}`,
    eventName: options.isGuardrail ? "error" : "purchase",
    aggregation: options.aggregation,
    denominatorEvent: options.denominatorEvent,
    valuePath: null,
    direction: options.direction,
    isGuardrail: options.isGuardrail,
  });
  return id;
}

async function addRollup(
  experimentId: string,
  variantKey: string,
  metricId: string,
  numerator: number,
  denominator: number,
  sumSquares = 0,
  source = "ingest",
): Promise<void> {
  await db.insert(rollups).values({
    id: crypto.randomUUID(),
    experimentId,
    variantKey,
    metricId,
    day: DAY,
    source,
    numerator,
    denominator,
    sumSquares,
  });
}

/**
 * A 50/50 two-arm experiment with one primary rate metric and one guardrail
 * rate metric. Both use the default `exposure` denominator, so their
 * denominators double as SRM exposure counts.
 */
async function seedScenario(options: ScenarioOptions = {}): Promise<Scenario> {
  const tenantId = options.tenantId ?? (await seedTenant());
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

  const variantDefs = [
    { key: "control", isControl: true, subStart: 0, subEnd: 5_000 },
    { key: "treatment", isControl: false, subStart: 5_000, subEnd: 10_000 },
  ];
  if (options.zeroWidthVariant === true) {
    variantDefs.push({ key: "empty", isControl: false, subStart: 10_000, subEnd: 10_000 });
  }
  for (const variant of variantDefs) {
    await db.insert(variants).values({
      id: crypto.randomUUID(),
      experimentId,
      key: variant.key,
      name: variant.key,
      payload: { key: variant.key },
      subStart: variant.subStart,
      subEnd: variant.subEnd,
      isControl: variant.isControl,
    });
  }

  await db.insert(configVersions).values({
    id: crypto.randomUUID(),
    experimentId,
    version: 1,
    changeSummary: "initial",
    snapshot: {},
    createdAt: new Date(),
  });

  const denominatorEvent = options.explicitExposure === true ? "exposure" : null;
  const primaryMetricId = await seedMetric(tenantId, {
    aggregation: "rate",
    direction: "higher_better",
    isGuardrail: false,
    denominatorEvent,
  });
  const guardrailMetricId = await seedMetric(tenantId, {
    aggregation: "rate",
    direction: "lower_better",
    isGuardrail: true,
    denominatorEvent,
  });
  await db.insert(experimentMetrics).values([
    {
      id: crypto.randomUUID(),
      experimentId,
      metricId: primaryMetricId,
      isPrimary: true,
    },
    {
      id: crypto.randomUUID(),
      experimentId,
      metricId: guardrailMetricId,
      isPrimary: false,
    },
  ]);

  // 10% vs 12% primary conversion, 1% vs 1% guardrail. The skewed scenario
  // keeps both rates but shifts exposure to 90/10, which breaks SRM.
  const controlDenominator = options.skewed === true ? 1_800 : 1_000;
  const treatmentDenominator = options.skewed === true ? 200 : 1_000;

  await addRollup(
    experimentId,
    "control",
    primaryMetricId,
    controlDenominator * 0.1,
    controlDenominator,
  );
  await addRollup(
    experimentId,
    "treatment",
    primaryMetricId,
    treatmentDenominator * 0.12,
    treatmentDenominator,
  );
  await addRollup(
    experimentId,
    "control",
    guardrailMetricId,
    controlDenominator * 0.01,
    controlDenominator,
  );
  await addRollup(
    experimentId,
    "treatment",
    guardrailMetricId,
    treatmentDenominator * 0.01,
    treatmentDenominator,
  );

  return { tenantId, experimentId, primaryMetricId, guardrailMetricId };
}

/**
 * A 50/50 two-arm experiment with a single primary `mean` metric. Rollups are
 * seeded by the test because the point is the report layer's variance math.
 */
async function seedMeanScenario(): Promise<{
  tenantId: string;
  experimentId: string;
  metricId: string;
}> {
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

  const metricId = crypto.randomUUID();
  await db.insert(metricDefinitions).values({
    id: metricId,
    tenantId,
    name: `Mean metric ${metricId}`,
    eventName: "purchase",
    aggregation: "mean",
    valuePath: "value",
    direction: "higher_better",
    isGuardrail: false,
  });
  await db.insert(experimentMetrics).values({
    id: crypto.randomUUID(),
    experimentId,
    metricId,
    isPrimary: true,
  });

  return { tenantId, experimentId, metricId };
}

async function snapshotsFor(experimentId: string) {
  return db
    .select()
    .from(reportSnapshots)
    .where(eq(reportSnapshots.experimentId, experimentId));
}

describe("report.refresh", () => {
  it("writes a full snapshot payload for one experiment", async () => {
    const scenario = await seedScenario();

    const output = await dispatchAction(
      base,
      actor(scenario.tenantId, "tenant_admin"),
      "report.refresh",
      { experiment_id: scenario.experimentId },
    );

    expect(output).toEqual({ refreshed: 1, failed: 0 });

    const snapshots = await snapshotsFor(scenario.experimentId);
    expect(snapshots).toHaveLength(1);
    const snapshot = snapshots[0]!;
    const payload = snapshot.payload as any;

    expect(payload.experiment_id).toBe(scenario.experimentId);
    expect(payload.status).toBe("running");
    expect(payload.config_version).toBe(1);
    expect(payload.day_range).toEqual({ start: DAY, end: DAY });
    expect(payload.primary_metric_id).toBe(scenario.primaryMetricId);
    expect(payload.computed_at).toEqual(expect.any(String));

    expect(payload.variants).toHaveLength(2);
    const control = payload.variants.find((variant: any) => variant.key === "control");
    const treatment = payload.variants.find(
      (variant: any) => variant.key === "treatment",
    );
    expect(control.is_control).toBe(true);
    expect(treatment.is_control).toBe(false);

    const primary = treatment.metrics.find(
      (metric: any) => metric.metric_id === scenario.primaryMetricId,
    );
    expect(primary).toMatchObject({
      value: 0.12,
      numerator: 120,
      denominator: 1_000,
      significant: false,
    });
    expect(primary.uplift_abs).toBeCloseTo(0.02, 10);
    expect(primary.uplift_rel).toBeCloseTo(0.2, 10);
    expect(primary.p_value).toBeCloseTo(0.1529, 3);

    // The control arm is the baseline: no uplift or significance of its own.
    const controlPrimary = control.metrics.find(
      (metric: any) => metric.metric_id === scenario.primaryMetricId,
    );
    expect(controlPrimary.uplift_abs).toBeNull();
    expect(controlPrimary.uplift_rel).toBeNull();
    expect(controlPrimary.p_value).toBeNull();

    expect(payload.srm.available).toBe(true);
    expect(payload.srm.breached).toBe(false);
    expect(payload.guardrails).toHaveLength(1);
    expect(payload.guardrails[0]).toMatchObject({
      metric_id: scenario.guardrailMetricId,
      variant_key: "treatment",
      breached: false,
    });
    expect(payload.suggested_conclusion.type).toBe("extend");
    expect(payload.alerts).toEqual([]);

    // The compact snapshot column is exactly the payload's alert subset.
    expect(snapshot.alerts).toEqual(payload.alerts);
  });

  it("computes Welch t significance for mean metrics from sum_squares", async () => {
    const scenario = await seedMeanScenario();

    // Control: [1,2,3,4] → n=4, Σx=10, Σx²=30 → mean 2.5,
    // unbiased s²=(30−4·2.5²)/(4−1)=5/3≈1.66667.
    // Treatment: [3,4,5,6,7,8] → n=6, Σx=33, Σx²=199 → mean 5.5,
    // unbiased s²=(199−6·5.5²)/(6−1)=17.5/5=3.5.
    // Welch: v1=3.5/6=0.58333, v2=(5/3)/4=0.41667, SE=1 → t=3,
    // df=1/(0.58333²/5+0.41667²/3)=135/17≈7.9412, two-sided
    // p≈0.0172165 (independently verified by numeric integration and a
    // continued-fraction incomplete-beta evaluation, not the implementation).
    await addRollup(
      scenario.experimentId,
      "control",
      scenario.metricId,
      10,
      4,
      30,
    );
    await addRollup(
      scenario.experimentId,
      "treatment",
      scenario.metricId,
      33,
      6,
      199,
    );

    await dispatchAction(
      base,
      actor(scenario.tenantId, "tenant_admin"),
      "report.refresh",
      { experiment_id: scenario.experimentId },
    );

    const [snapshot] = await snapshotsFor(scenario.experimentId);
    const payload = snapshot!.payload as any;
    const control = payload.variants.find(
      (variant: any) => variant.key === "control",
    );
    const treatment = payload.variants.find(
      (variant: any) => variant.key === "treatment",
    );

    const controlMetric = control.metrics.find(
      (metric: any) => metric.metric_id === scenario.metricId,
    );
    const treatmentMetric = treatment.metrics.find(
      (metric: any) => metric.metric_id === scenario.metricId,
    );

    expect(treatmentMetric).toMatchObject({
      aggregation: "mean",
      value: 5.5,
      numerator: 33,
      denominator: 6,
      significant: true,
    });
    expect(treatmentMetric.uplift_abs).toBeCloseTo(3, 10);
    expect(treatmentMetric.uplift_rel).toBeCloseTo(1.2, 10);
    expect(treatmentMetric.p_value).toBeCloseTo(0.0172165, 6);

    // The control arm is still the baseline for itself.
    expect(controlMetric.p_value).toBeNull();
  });

  it("reports mean significance as null when it is untestable", async () => {
    const scenario = await seedMeanScenario();
    const controlRows = and(
      eq(rollups.experimentId, scenario.experimentId),
      eq(rollups.variantKey, "control"),
      eq(rollups.metricId, scenario.metricId),
    );

    // Legacy row: no variance accumulator, so the mean variance clamps to 0.
    await addRollup(
      scenario.experimentId,
      "control",
      scenario.metricId,
      10,
      4,
      0,
    );
    await addRollup(
      scenario.experimentId,
      "treatment",
      scenario.metricId,
      33,
      6,
      199,
    );

    const refresh = async () => {
      await dispatchAction(
        base,
        actor(scenario.tenantId, "tenant_admin"),
        "report.refresh",
        { experiment_id: scenario.experimentId },
      );
      const [snapshot] = await snapshotsFor(scenario.experimentId);
      const payload = snapshot!.payload as any;
      const treatment = payload.variants.find(
        (variant: any) => variant.key === "treatment",
      );
      return treatment.metrics.find(
        (metric: any) => metric.metric_id === scenario.metricId,
      );
    };

    expect((await refresh()).p_value).toBeNull();

    // n < 2: a single value row cannot estimate variance.
    await db
      .update(rollups)
      .set({ numerator: 2.5, denominator: 1, sumSquares: 6.25 })
      .where(controlRows);
    expect((await refresh()).p_value).toBeNull();

    // Constant series: s² = 16/4 − 2² = 0 is non-positive → untestable.
    await db
      .update(rollups)
      .set({ numerator: 8, denominator: 4, sumSquares: 16 })
      .where(controlRows);
    expect((await refresh()).p_value).toBeNull();
  });

  it("does not fabricate mean significance from mixed legacy and new sum_squares rows", async () => {
    const scenario = await seedMeanScenario();

    // Control mixes a legacy M3 row (no x² accumulator) with a post-M4 row.
    // Treating the summed accumulator as a real variance would understate it
    // and report a spurious significant difference against the treatment arm.
    await addRollup(
      scenario.experimentId,
      "control",
      scenario.metricId,
      4,
      4,
      0,
      "ingest",
    );
    await addRollup(
      scenario.experimentId,
      "control",
      scenario.metricId,
      40,
      4,
      400,
      "backfill:m4",
    );
    // Treatment is fully post-M4 and clearly different (mean 25, s² 500/3).
    await addRollup(
      scenario.experimentId,
      "treatment",
      scenario.metricId,
      100,
      4,
      3_000,
    );

    await dispatchAction(
      base,
      actor(scenario.tenantId, "tenant_admin"),
      "report.refresh",
      { experiment_id: scenario.experimentId },
    );

    const [snapshot] = await snapshotsFor(scenario.experimentId);
    const payload = snapshot!.payload as any;
    const treatment = payload.variants.find(
      (variant: any) => variant.key === "treatment",
    );
    const metric = treatment.metrics.find(
      (entry: any) => entry.metric_id === scenario.metricId,
    );

    // Mixed data is untestable, not "significant": p must be null.
    expect(metric.value).toBe(25);
    expect(metric.p_value).toBeNull();
    expect(metric.significant).toBe(false);
  });

  it("keeps exactly one snapshot per experiment across repeated refreshes", async () => {
    const scenario = await seedScenario();

    await dispatchAction(
      base,
      actor(scenario.tenantId, "tenant_admin"),
      "report.refresh",
      { experiment_id: scenario.experimentId },
    );
    const [first] = await snapshotsFor(scenario.experimentId);
    const firstTreatment = (first!.payload as any).variants.find(
      (variant: any) => variant.key === "treatment",
    );
    expect(
      firstTreatment.metrics.find(
        (entry: any) => entry.metric_id === scenario.primaryMetricId,
      ).value,
    ).toBe(0.12);

    // Change the underlying data, then refresh again. The unique
    // experiment_id index + upsert must update the single row, not add one.
    await db
      .update(rollups)
      .set({ numerator: 200 })
      .where(
        and(
          eq(rollups.experimentId, scenario.experimentId),
          eq(rollups.variantKey, "treatment"),
          eq(rollups.metricId, scenario.primaryMetricId),
        ),
      );

    await dispatchAction(
      base,
      actor(scenario.tenantId, "tenant_admin"),
      "report.refresh",
      { experiment_id: scenario.experimentId },
    );

    const snapshots = await snapshotsFor(scenario.experimentId);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.id).toBe(first!.id);
    const updatedTreatment = (snapshots[0]!.payload as any).variants.find(
      (variant: any) => variant.key === "treatment",
    );
    expect(
      updatedTreatment.metrics.find(
        (entry: any) => entry.metric_id === scenario.primaryMetricId,
      ).value,
    ).toBe(0.2);
  });

  it("rejects a single experiment refresh with no metrics as 400 no_metrics", async () => {
    const scenario = await seedScenario();
    await db
      .delete(experimentMetrics)
      .where(eq(experimentMetrics.experimentId, scenario.experimentId));

    await expect(
      dispatchAction(
        base,
        actor(scenario.tenantId, "tenant_admin"),
        "report.refresh",
        { experiment_id: scenario.experimentId },
      ),
    ).rejects.toMatchObject({ status: 400, code: "no_metrics" });

    expect(await snapshotsFor(scenario.experimentId)).toHaveLength(0);
  });

  it("counts a running experiment with no metrics as failed instead of snapshotting it", async () => {
    const tenantId = await seedTenant();
    const withMetrics = await seedScenario({ tenantId });
    const noMetrics = await seedScenario({ tenantId });
    await db
      .delete(experimentMetrics)
      .where(eq(experimentMetrics.experimentId, noMetrics.experimentId));

    const output = await dispatchAction(
      base,
      actor(tenantId, "tenant_admin"),
      "report.refresh",
      {},
    );

    expect(output).toEqual({ refreshed: 1, failed: 1 });
    expect(await snapshotsFor(withMetrics.experimentId)).toHaveLength(1);
    expect(await snapshotsFor(noMetrics.experimentId)).toHaveLength(0);
  });

  it("skips running experiments with no metrics in the cron sweep", async () => {
    const scenario = await seedScenario();
    await db
      .delete(experimentMetrics)
      .where(eq(experimentMetrics.experimentId, scenario.experimentId));
    vi.spyOn(console, "log").mockImplementation(() => {});

    const output = await handleScheduledReportRefresh(testEnv);

    expect(output).toEqual({ refreshed: 0, skipped: 1 });
    expect(await snapshotsFor(scenario.experimentId)).toHaveLength(0);
  });

  it("refreshes every running experiment in the tenant, skipping paused and other tenants", async () => {
    const tenantId = await seedTenant();
    const running = await seedScenario({ tenantId, status: "running" });
    const paused = await seedScenario({ tenantId, status: "paused" });
    const otherTenantRunning = await seedScenario({ status: "running" });

    const output = await dispatchAction(
      base,
      actor(tenantId, "experimenter"),
      "report.refresh",
      {},
    );

    expect(output).toEqual({ refreshed: 1, failed: 0 });
    expect(await snapshotsFor(running.experimentId)).toHaveLength(1);
    expect(await snapshotsFor(paused.experimentId)).toHaveLength(0);
    expect(await snapshotsFor(otherTenantRunning.experimentId)).toHaveLength(0);
  });

  it("keeps zero-traffic and zero-width arms visible without breaking SRM", async () => {
    const scenario = await seedScenario({ zeroWidthVariant: true });

    await dispatchAction(
      base,
      actor(scenario.tenantId, "tenant_admin"),
      "report.refresh",
      { experiment_id: scenario.experimentId },
    );

    const [snapshot] = await snapshotsFor(scenario.experimentId);
    const payload = snapshot!.payload as any;

    // The variant list is authoritative: an arm with no rollups is present
    // with empty accumulators, not silently dropped.
    expect(payload.variants).toHaveLength(3);
    const empty = payload.variants.find((variant: any) => variant.key === "empty");
    expect(empty.metrics).toHaveLength(2);
    expect(empty.metrics[0]).toMatchObject({
      numerator: 0,
      denominator: 0,
      value: null,
      significant: false,
    });

    // The zero-width arm is excluded from the SRM test set (df over the
    // remaining arms), so it cannot force `available: false`.
    expect(payload.srm.available).toBe(true);
    expect(payload.srm.df).toBe(1);
    expect(payload.srm.expected.map((entry: any) => entry.variant_key)).toEqual([
      "control",
      "treatment",
    ]);
  });

  it("treats an explicit exposure denominator as SRM exposure", async () => {
    const scenario = await seedScenario({ explicitExposure: true });

    await dispatchAction(
      base,
      actor(scenario.tenantId, "tenant_admin"),
      "report.refresh",
      { experiment_id: scenario.experimentId },
    );

    const [snapshot] = await snapshotsFor(scenario.experimentId);
    const payload = snapshot!.payload as any;

    // `denominator_event: "exposure"` behaves exactly like the omitted form,
    // so both metrics qualify as exposure sources, but only the single
    // canonical (earliest-attached) one is counted: 1,000 exposures per arm,
    // not the 2,000 sum of both attached metrics.
    expect(payload.srm.available).toBe(true);
    expect(payload.srm.df).toBe(1);
    expect(payload.srm.observed).toEqual([
      { variant_key: "control", count: 1_000 },
      { variant_key: "treatment", count: 1_000 },
    ]);
    expect(payload.srm.breached).toBe(false);
  });

  it("records srm_breached alerts for skewed exposure", async () => {
    const scenario = await seedScenario({ skewed: true });

    await dispatchAction(
      base,
      actor(scenario.tenantId, "tenant_admin"),
      "report.refresh",
      { experiment_id: scenario.experimentId },
    );

    const [snapshot] = await snapshotsFor(scenario.experimentId);
    const payload = snapshot!.payload as any;
    const alerts = snapshot!.alerts as Array<{ type: string }>;

    expect(payload.srm.breached).toBe(true);
    expect(payload.suggested_conclusion.type).toBe("investigate");
    expect(alerts.some((alert) => alert.type === "srm_breached")).toBe(true);
    expect(alerts).toEqual(payload.alerts);

    // experiment.list exposes the same compact alert subset for the list
    // badges, and does so for read-only members as well.
    const rows = (await dispatchAction(
      base,
      actor(scenario.tenantId, "viewer"),
      "experiment.list",
      {},
    )) as Array<{ id: string; alerts: unknown }>;
    const listed = rows.find((row) => row.id === scenario.experimentId);
    expect(listed?.alerts).toEqual(snapshot!.alerts);
  });
});

describe("trust policy", () => {
  it("merges tenant overrides over the pinned defaults", async () => {
    const tenantId = await seedTenant();

    const initial = (await dispatchAction(
      base,
      actor(tenantId, "viewer"),
      "trust.get",
      {},
    )) as { policies: Record<string, string> };
    expect(initial.policies).toEqual(DEFAULT_TRUST_POLICIES);

    const set = await dispatchAction(
      base,
      actor(tenantId, "tenant_admin"),
      "trust.set",
      { action: "report.refresh", mode: "confirm" },
    );
    expect(set).toEqual({ ok: true });

    const merged = (await dispatchAction(
      base,
      actor(tenantId, "viewer"),
      "trust.get",
      {},
    )) as { policies: Record<string, string> };
    expect(merged.policies).toEqual({
      ...DEFAULT_TRUST_POLICIES,
      "report.refresh": "confirm",
    });
  });

  it("makes the cron skip a tenant whose report.refresh policy is confirm", async () => {
    const scenario = await seedScenario();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    // Default policy is auto: the cron refreshes.
    const first = await handleScheduledReportRefresh(testEnv);
    expect(first).toEqual({ refreshed: 1, skipped: 0 });
    expect(await snapshotsFor(scenario.experimentId)).toHaveLength(1);

    await db.delete(reportSnapshots);
    await dispatchAction(
      base,
      actor(scenario.tenantId, "tenant_admin"),
      "trust.set",
      { action: "report.refresh", mode: "confirm" },
    );

    const second = await handleScheduledReportRefresh(testEnv);
    expect(second).toEqual({ refreshed: 0, skipped: 1 });
    expect(await snapshotsFor(scenario.experimentId)).toHaveLength(0);
    expect(
      logSpy.mock.calls.some((call) =>
        call.some(
          (part) =>
            typeof part === "string" &&
            part.includes("report-refresh") &&
            part.includes("skipped"),
        ),
      ),
    ).toBe(true);
  });

  it("rejects trust.set for an unregistered action as invalid_params", async () => {
    const tenantId = await seedTenant();

    await expect(
      dispatchAction(base, actor(tenantId, "tenant_admin"), "trust.set", {
        action: "experiment.teleport",
        mode: "auto",
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });

    const rows = await db
      .select()
      .from(trustPolicies)
      .where(eq(trustPolicies.tenantId, tenantId));
    expect(rows).toHaveLength(0);
  });

  it("rejects trust.set from non-admin members", async () => {
    const tenantId = await seedTenant();

    await expect(
      dispatchAction(base, actor(tenantId, "experimenter"), "trust.set", {
        action: "report.refresh",
        mode: "confirm",
      }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    const rows = await db
      .select()
      .from(trustPolicies)
      .where(and(eq(trustPolicies.tenantId, tenantId)));
    expect(rows).toHaveLength(0);
  });
});
