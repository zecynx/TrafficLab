import { eq, inArray } from "drizzle-orm";
import type { Database } from "../db/database";
import {
  apiTokens,
  auditLogs,
  configVersions,
  eventWebhooks,
  experimentLinks,
  experimentMetrics,
  experiments,
  layers,
  linkConfigs,
  memberships,
  metricDefinitions,
  qjRounds,
  reportSnapshots,
  rollupFacts,
  rollups,
  setupState,
  tenants,
  trustPolicies,
  users,
  variantQjData,
  variants,
} from "../db/schema";
import type { PasswordHasher } from "../ports";
import { refreshReportSnapshot } from "../reports/compute";
import { DEMO_ADMIN_EMAIL, DEMO_EXPERIMENTER_EMAIL } from "./gate";
/**
 * The public showcase scenario. Every id is stable so a reseed is
 * inspectable and reproducible; the rollup values come from a seeded PRNG so
 * the same day always renders the same report.
 */
export const DEMO_TENANT_ID = "demo-tenant";
export const DEMO_TENANT_NAME = "TrafficLab 演示租户";

/** Shared by both loginable demo accounts (same password as QueryJudge demo). */
export const DEMO_PASSWORD = "demo2026";

export const DEMO_ADMIN_USER_ID = "demo-user-admin";
export const DEMO_EXPERIMENTER_USER_ID = "demo-user-experimenter";

export const DEMO_RANKING_LAYER_ID = "demo-layer-ranking";
export const DEMO_UI_LAYER_ID = "demo-layer-ui";

export const DEMO_CTR_METRIC_ID = "demo-metric-ctr";
export const DEMO_CLICKS_METRIC_ID = "demo-metric-clicks-per-user";
export const DEMO_EXIT_METRIC_ID = "demo-metric-exit-rate";

export const DEMO_RUNNING_EXPERIMENT_ID = "demo-experiment-ranking-v2";
export const DEMO_CONCLUDED_EXPERIMENT_ID = "demo-experiment-ranking-v1";
export const DEMO_DRAFT_EXPERIMENT_ID = "demo-experiment-filter-draft";

const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_DAYS = 14;
const INGEST_SOURCE = "ingest";
/** D1 caps a statement at 100 bound parameters; 10 rows × 9 columns is safe. */
const ROLLUPS_PER_STATEMENT = 10;

/** mulberry32 — small, deterministic, and dependency-free. */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * 14 consecutive UTC days ending `endOffsetDays` before today. Keeping the
 * window relative to "today" means the demo always looks current after the
 * daily reset; the values themselves are deterministic for a given day.
 */
function utcDayWindow(endOffsetDays: number): string[] {
  const end = new Date();
  end.setUTCHours(0, 0, 0, 0);
  const days: string[] = [];
  for (let offset = HISTORY_DAYS - 1; offset >= 0; offset -= 1) {
    const day = new Date(
      end.getTime() - (offset + endOffsetDays) * DAY_MS,
    );
    days.push(day.toISOString().slice(0, 10));
  }
  return days;
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

/**
 * Delete every row that belongs to the demo tenant, including anything a
 * visitor created during an interactive session. Deletion is scoped by
 * tenant/experiment subqueries rather than fixed ids so visitor rows cannot
 * survive, and the order is FK-safe (children before parents).
 */
async function wipeDemoTenant(db: Database): Promise<void> {
  const demoMemberships = await db
    .select({ userId: memberships.userId })
    .from(memberships)
    .where(eq(memberships.tenantId, DEMO_TENANT_ID));

  const demoUserIds = [
    ...new Set([
      ...demoMemberships.map((membership) => membership.userId),
      DEMO_ADMIN_USER_ID,
      DEMO_EXPERIMENTER_USER_ID,
    ]),
  ];

  const demoExperimentIds = db
    .select({ id: experiments.id })
    .from(experiments)
    .where(eq(experiments.tenantId, DEMO_TENANT_ID));

  await db.unitOfWork((tx) => [
    tx
      .delete(reportSnapshots)
      .where(inArray(reportSnapshots.experimentId, demoExperimentIds)),
    tx.delete(rollups).where(inArray(rollups.experimentId, demoExperimentIds)),
    // Dimensional facts reference both the experiment and metric definitions.
    // `dimension_sets` are shared canonical tuples, so they are not deleted.
    tx
      .delete(rollupFacts)
      .where(inArray(rollupFacts.experimentId, demoExperimentIds)),
    tx
      .delete(qjRounds)
      .where(inArray(qjRounds.experimentId, demoExperimentIds)),
    tx
      .delete(variantQjData)
      .where(inArray(variantQjData.experimentId, demoExperimentIds)),
    tx
      .delete(experimentLinks)
      .where(inArray(experimentLinks.experimentId, demoExperimentIds)),
    tx
      .delete(experimentMetrics)
      .where(inArray(experimentMetrics.experimentId, demoExperimentIds)),
    tx
      .delete(configVersions)
      .where(inArray(configVersions.experimentId, demoExperimentIds)),
    tx.delete(variants).where(inArray(variants.experimentId, demoExperimentIds)),
    tx.delete(experiments).where(eq(experiments.tenantId, DEMO_TENANT_ID)),
    tx.delete(layers).where(eq(layers.tenantId, DEMO_TENANT_ID)),
    tx
      .delete(metricDefinitions)
      .where(eq(metricDefinitions.tenantId, DEMO_TENANT_ID)),
    tx.delete(linkConfigs).where(eq(linkConfigs.tenantId, DEMO_TENANT_ID)),
    tx.delete(trustPolicies).where(eq(trustPolicies.tenantId, DEMO_TENANT_ID)),
    tx.delete(eventWebhooks).where(eq(eventWebhooks.tenantId, DEMO_TENANT_ID)),
    tx.delete(auditLogs).where(eq(auditLogs.tenantId, DEMO_TENANT_ID)),
    tx.delete(apiTokens).where(eq(apiTokens.tenantId, DEMO_TENANT_ID)),
    tx.delete(memberships).where(eq(memberships.tenantId, DEMO_TENANT_ID)),
    tx.delete(users).where(inArray(users.id, demoUserIds)),
    tx.delete(tenants).where(eq(tenants.id, DEMO_TENANT_ID)),
  ]);
}

interface ArmProfile {
  /** Click-through rate (numerator / exposure). */
  ctr: number;
  /** Clicks per exposed unit (count metric). */
  clicks: number;
  /** Guardrail exit rate (numerator / exposure). */
  exit: number;
}

interface RollupProfile {
  experimentId: string;
  days: string[];
  seed: number;
  control: ArmProfile;
  treatment: ArmProfile;
}

/**
 * Synthetic per-day rollups with deterministic noise. Exposures are split
 * symmetrically so the two arms always receive the same total traffic (SRM
 * stays balanced), while the rate/count values carry small seeded variation
 * so the report does not look like a flat hand-written table.
 */
function buildRollupRows(
  profile: RollupProfile,
): Array<typeof rollups.$inferInsert> {
  const rng = createRng(profile.seed);
  const rows: Array<typeof rollups.$inferInsert> = [];

  const noisy = (base: number, spread: number): number =>
    base + (rng() - 0.5) * spread;

  for (const day of profile.days) {
    const baseExposures = 1_200 + Math.floor(rng() * 400);
    const jitter = Math.round((rng() - 0.5) * 120);
    const controlDenominator = baseExposures + jitter;
    const treatmentDenominator = baseExposures - jitter;

    const controlRates = {
      ctr: noisy(profile.control.ctr, 0.006),
      clicks: noisy(profile.control.clicks, 0.12),
      exit: noisy(profile.control.exit, 0.004),
    };
    const treatmentRates = {
      ctr: noisy(profile.treatment.ctr, 0.006),
      clicks: noisy(profile.treatment.clicks, 0.12),
      exit: noisy(profile.treatment.exit, 0.004),
    };

    const push = (
      variantKey: "control" | "treatment",
      metricId: string,
      metricKey: string,
      numerator: number,
      denominator: number,
    ): void => {
      rows.push({
        id: `${profile.experimentId}-${variantKey}-${metricKey}-${day}`,
        experimentId: profile.experimentId,
        variantKey,
        metricId,
        day,
        source: INGEST_SOURCE,
        numerator,
        denominator,
        sumSquares: 0,
      });
    };

    push(
      "control",
      DEMO_CTR_METRIC_ID,
      "ctr",
      Math.round(controlDenominator * controlRates.ctr),
      controlDenominator,
    );
    push(
      "treatment",
      DEMO_CTR_METRIC_ID,
      "ctr",
      Math.round(treatmentDenominator * treatmentRates.ctr),
      treatmentDenominator,
    );
    push(
      "control",
      DEMO_CLICKS_METRIC_ID,
      "clicks",
      Math.round(controlDenominator * controlRates.clicks),
      controlDenominator,
    );
    push(
      "treatment",
      DEMO_CLICKS_METRIC_ID,
      "clicks",
      Math.round(treatmentDenominator * treatmentRates.clicks),
      treatmentDenominator,
    );
    push(
      "control",
      DEMO_EXIT_METRIC_ID,
      "exit",
      Math.round(controlDenominator * controlRates.exit),
      controlDenominator,
    );
    push(
      "treatment",
      DEMO_EXIT_METRIC_ID,
      "exit",
      Math.round(treatmentDenominator * treatmentRates.exit),
      treatmentDenominator,
    );
  }

  return rows;
}

interface VariantSeed {
  id: string;
  experimentId: string;
  key: string;
  name: string;
  payload: unknown;
  subStart: number;
  subEnd: number;
  isControl: boolean;
}

interface ExperimentSeed {
  id: string;
  tenantId: string;
  layerId: string;
  name: string;
  status: "draft" | "running" | "concluded";
  rangeStart: number;
  rangeEnd: number;
  unallocated: "control";
  decision: unknown;
  createdBy: string;
  createdAt: Date;
}

/** The `{ experiment, variants }` JSON shape every config version stores. */
function configSnapshot(
  experiment: ExperimentSeed,
  variantRows: VariantSeed[],
) {
  return {
    experiment: {
      ...experiment,
      createdAt: experiment.createdAt.toISOString(),
    },
    variants: variantRows.map((variant) => ({ ...variant })),
  };
}

/**
 * Build the complete demo scenario into the current D1 database. The demo
 * tenant is wiped first, so this is safe to call from both the initial seed
 * and the daily reset.
 */
export async function seedDemo(
  db: Database,
  passwords: PasswordHasher,
): Promise<void> {
  await wipeDemoTenant(db);

  const now = Date.now();
  const baseTime = new Date(now - 30 * DAY_MS);
  const passwordHash = await passwords.hash(DEMO_PASSWORD);

  const runningExperiment: ExperimentSeed = {
    id: DEMO_RUNNING_EXPERIMENT_ID,
    tenantId: DEMO_TENANT_ID,
    layerId: DEMO_RANKING_LAYER_ID,
    name: "搜索结果排序 v2",
    status: "running",
    rangeStart: 0,
    rangeEnd: 5_000,
    unallocated: "control",
    decision: null,
    createdBy: DEMO_ADMIN_USER_ID,
    createdAt: new Date(now - 14 * DAY_MS),
  };
  const concludedDecision = {
    type: "rollout" as const,
    variant_key: "treatment",
    reason: "CTR +25%、人均点击提升，护栏退出率无恶化",
  };
  const concludedExperiment: ExperimentSeed = {
    id: DEMO_CONCLUDED_EXPERIMENT_ID,
    tenantId: DEMO_TENANT_ID,
    layerId: DEMO_RANKING_LAYER_ID,
    name: "搜索结果排序 v1",
    status: "concluded",
    rangeStart: 5_000,
    rangeEnd: 10_000,
    unallocated: "control",
    decision: concludedDecision,
    createdBy: DEMO_ADMIN_USER_ID,
    createdAt: new Date(now - 20 * DAY_MS),
  };
  const draftExperiment: ExperimentSeed = {
    id: DEMO_DRAFT_EXPERIMENT_ID,
    tenantId: DEMO_TENANT_ID,
    layerId: DEMO_UI_LAYER_ID,
    name: "新版筛选组件",
    status: "draft",
    rangeStart: 0,
    rangeEnd: 3_000,
    unallocated: "control",
    decision: null,
    createdBy: DEMO_EXPERIMENTER_USER_ID,
    createdAt: new Date(now - DAY_MS),
  };
  const experimentRows: ExperimentSeed[] = [
    runningExperiment,
    concludedExperiment,
    draftExperiment,
  ];

  const runningVariants: VariantSeed[] = [
    {
      id: "demo-variant-running-control",
      experimentId: runningExperiment.id,
      key: "control",
      name: "对照：当前排序",
      payload: { ranking: "baseline" },
      subStart: 0,
      subEnd: 2_500,
      isControl: true,
    },
    {
      id: "demo-variant-running-treatment",
      experimentId: runningExperiment.id,
      key: "treatment",
      name: "实验：个性化排序",
      payload: { ranking: "personalized" },
      subStart: 2_500,
      subEnd: 5_000,
      isControl: false,
    },
  ];
  const concludedVariants: VariantSeed[] = [
    {
      id: "demo-variant-concluded-control",
      experimentId: concludedExperiment.id,
      key: "control",
      name: "对照：旧排序",
      payload: { ranking: "legacy" },
      subStart: 5_000,
      subEnd: 7_500,
      isControl: true,
    },
    {
      id: "demo-variant-concluded-treatment",
      experimentId: concludedExperiment.id,
      key: "treatment",
      name: "实验：相关性排序",
      payload: { ranking: "relevance" },
      subStart: 7_500,
      subEnd: 10_000,
      isControl: false,
    },
  ];
  const draftVariants: VariantSeed[] = [
    {
      id: "demo-variant-draft-control",
      experimentId: draftExperiment.id,
      key: "control",
      name: "对照：旧筛选",
      payload: { filter: "legacy" },
      subStart: 0,
      subEnd: 1_500,
      isControl: true,
    },
    {
      id: "demo-variant-draft-treatment",
      experimentId: draftExperiment.id,
      key: "treatment",
      name: "实验：快捷筛选",
      payload: { filter: "quick" },
      subStart: 1_500,
      subEnd: 3_000,
      isControl: false,
    },
  ];
  const variantRows = [
    ...runningVariants,
    ...concludedVariants,
    ...draftVariants,
  ];

  const metricCreatedAt = baseTime;
  const metricRows: Array<typeof metricDefinitions.$inferInsert> = [
    {
      id: DEMO_CTR_METRIC_ID,
      tenantId: DEMO_TENANT_ID,
      name: "CTR",
      eventName: "click",
      aggregation: "rate",
      // `null` means the default `exposure` denominator, which makes this the
      // canonical SRM source.
      denominatorEvent: null,
      valuePath: null,
      direction: "higher_better",
      isGuardrail: false,
      createdAt: metricCreatedAt,
    },
    {
      id: DEMO_CLICKS_METRIC_ID,
      tenantId: DEMO_TENANT_ID,
      name: "人均点击",
      eventName: "click",
      aggregation: "count",
      denominatorEvent: null,
      valuePath: null,
      direction: "higher_better",
      isGuardrail: false,
      createdAt: new Date(metricCreatedAt.getTime() + 1_000),
    },
    {
      id: DEMO_EXIT_METRIC_ID,
      tenantId: DEMO_TENANT_ID,
      name: "退出率",
      eventName: "exit",
      aggregation: "rate",
      denominatorEvent: null,
      valuePath: null,
      direction: "lower_better",
      isGuardrail: true,
      createdAt: new Date(metricCreatedAt.getTime() + 2_000),
    },
  ];

  const attachBase = new Date(now - 13 * DAY_MS);
  const experimentMetricRows: Array<typeof experimentMetrics.$inferInsert> = [
    {
      id: "demo-em-running-ctr",
      experimentId: runningExperiment.id,
      metricId: DEMO_CTR_METRIC_ID,
      isPrimary: true,
      createdAt: attachBase,
    },
    {
      id: "demo-em-running-clicks",
      experimentId: runningExperiment.id,
      metricId: DEMO_CLICKS_METRIC_ID,
      isPrimary: false,
      createdAt: new Date(attachBase.getTime() + 1_000),
    },
    {
      id: "demo-em-running-exit",
      experimentId: runningExperiment.id,
      metricId: DEMO_EXIT_METRIC_ID,
      isPrimary: false,
      createdAt: new Date(attachBase.getTime() + 2_000),
    },
    {
      id: "demo-em-concluded-ctr",
      experimentId: concludedExperiment.id,
      metricId: DEMO_CTR_METRIC_ID,
      isPrimary: true,
      createdAt: new Date(attachBase.getTime() + 10_000),
    },
    {
      id: "demo-em-concluded-clicks",
      experimentId: concludedExperiment.id,
      metricId: DEMO_CLICKS_METRIC_ID,
      isPrimary: false,
      createdAt: new Date(attachBase.getTime() + 11_000),
    },
    {
      id: "demo-em-concluded-exit",
      experimentId: concludedExperiment.id,
      metricId: DEMO_EXIT_METRIC_ID,
      isPrimary: false,
      createdAt: new Date(attachBase.getTime() + 12_000),
    },
    {
      id: "demo-em-draft-ctr",
      experimentId: draftExperiment.id,
      metricId: DEMO_CTR_METRIC_ID,
      isPrimary: true,
      createdAt: new Date(attachBase.getTime() + 20_000),
    },
    {
      id: "demo-em-draft-exit",
      experimentId: draftExperiment.id,
      metricId: DEMO_EXIT_METRIC_ID,
      isPrimary: false,
      createdAt: new Date(attachBase.getTime() + 21_000),
    },
  ];

  const configVersionRows: Array<typeof configVersions.$inferInsert> = [
    {
      id: "demo-config-running-v1",
      experimentId: runningExperiment.id,
      version: 1,
      changeSummary: "initial",
      snapshot: configSnapshot(
        { ...runningExperiment, status: "draft" },
        runningVariants,
      ),
      createdAt: runningExperiment.createdAt,
    },
    {
      id: "demo-config-running-v2",
      experimentId: runningExperiment.id,
      version: 2,
      changeSummary: "status draft → running",
      snapshot: configSnapshot(runningExperiment, runningVariants),
      createdAt: new Date(now - 13 * DAY_MS),
    },
    {
      id: "demo-config-concluded-v1",
      experimentId: concludedExperiment.id,
      version: 1,
      changeSummary: "initial",
      snapshot: configSnapshot(
        { ...concludedExperiment, status: "draft", decision: null },
        concludedVariants,
      ),
      createdAt: concludedExperiment.createdAt,
    },
    {
      id: "demo-config-concluded-v2",
      experimentId: concludedExperiment.id,
      version: 2,
      changeSummary: "status draft → running",
      snapshot: configSnapshot(
        { ...concludedExperiment, status: "running", decision: null },
        concludedVariants,
      ),
      createdAt: new Date(now - 14 * DAY_MS),
    },
    {
      id: "demo-config-concluded-v3",
      experimentId: concludedExperiment.id,
      version: 3,
      changeSummary: "concluded: rollout treatment",
      snapshot: configSnapshot(concludedExperiment, concludedVariants),
      createdAt: new Date(now - 2 * DAY_MS),
    },
    {
      id: "demo-config-draft-v1",
      experimentId: draftExperiment.id,
      version: 1,
      changeSummary: "initial",
      snapshot: configSnapshot(draftExperiment, draftVariants),
      createdAt: draftExperiment.createdAt,
    },
  ];

  const runningRollups = buildRollupRows({
    experimentId: runningExperiment.id,
    days: utcDayWindow(0),
    seed: 0x5eed_0001,
    control: { ctr: 0.08, clicks: 1.7, exit: 0.055 },
    treatment: { ctr: 0.1, clicks: 2.05, exit: 0.052 },
  });
  const concludedRollups = buildRollupRows({
    experimentId: concludedExperiment.id,
    days: utcDayWindow(2),
    seed: 0x5eed_0002,
    control: { ctr: 0.09, clicks: 1.8, exit: 0.06 },
    treatment: { ctr: 0.11, clicks: 2.1, exit: 0.057 },
  });
  const rollupRows = [...runningRollups, ...concludedRollups];

  await db.insert(tenants).values({
    id: DEMO_TENANT_ID,
    name: DEMO_TENANT_NAME,
    createdAt: baseTime,
  });
  await db.insert(users).values([
    {
      id: DEMO_ADMIN_USER_ID,
      email: DEMO_ADMIN_EMAIL,
      name: "演示管理员",
      passwordHash,
      createdAt: baseTime,
    },
    {
      id: DEMO_EXPERIMENTER_USER_ID,
      email: DEMO_EXPERIMENTER_EMAIL,
      name: "演示实验员",
      passwordHash,
      createdAt: baseTime,
    },
  ]);
  await db.insert(memberships).values([
    {
      id: "demo-membership-admin",
      userId: DEMO_ADMIN_USER_ID,
      tenantId: DEMO_TENANT_ID,
      role: "tenant_admin",
      createdAt: baseTime,
    },
    {
      id: "demo-membership-experimenter",
      userId: DEMO_EXPERIMENTER_USER_ID,
      tenantId: DEMO_TENANT_ID,
      role: "experimenter",
      createdAt: baseTime,
    },
  ]);
  await db.insert(layers).values([
    {
      id: DEMO_RANKING_LAYER_ID,
      tenantId: DEMO_TENANT_ID,
      name: "搜索排序",
      description: "电商搜索结果排序策略实验",
      salt: "1a2b3c4d5e6f7081",
      allocationVersion: 2,
      createdAt: baseTime,
    },
    {
      id: DEMO_UI_LAYER_ID,
      tenantId: DEMO_TENANT_ID,
      name: "页面 UI",
      description: "搜索页与商品卡片的界面实验",
      salt: "8f7e6d5c4b3a2910",
      allocationVersion: 1,
      createdAt: new Date(baseTime.getTime() + 1_000),
    },
  ]);
  await db.insert(metricDefinitions).values(metricRows);
  await db.insert(experiments).values(experimentRows);
  await db.insert(variants).values(variantRows);
  await db.insert(configVersions).values(configVersionRows);
  await db.insert(experimentMetrics).values(experimentMetricRows);

  for (const rows of chunk(rollupRows, ROLLUPS_PER_STATEMENT)) {
    await db.insert(rollups).values(rows);
  }

  // Snapshots go through the same compute path the cron uses, so the demo's
  // list badges and report payloads never drift from a live computation.
  for (const experiment of experimentRows) {
    await refreshReportSnapshot(db, experiment.id);
  }

  // Close public registration on a fresh demo database (kept across wipes so
  // visitors can never bootstrap their own tenant on the showcase instance).
  const [setup] = await db
    .select({ id: setupState.id })
    .from(setupState)
    .limit(1);
  if (setup === undefined) {
    await db.insert(setupState).values({ id: "bootstrap" });
  }
}
