import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { z } from "zod";
import { findFreeRange, subRanges } from "../bucketing/allocate";
import {
  configVersions,
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  reportSnapshots,
  rollupFacts,
  rollups,
  variants,
  type ExperimentStatus,
  type UnallocatedMode,
} from "../db/schema";
import type { ReportAlert } from "../reports/compute";
import {
  ActionError,
  defineAction,
  type ActionContext,
  type Permission,
} from "./types";

/** Layer/experiment writes are available to admins and experimenters. */
const experimentWritePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter"],
};

/** Any authenticated tenant member may read experiments. */
const experimentReadPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
};

/** Variant shares must sum to 1 within this tolerance. */
const SHARE_TOLERANCE = 1e-9;

/** The layer bucket space is `[0, 10000)`; a traffic share maps to a size. */
const BUCKET_COUNT = 10_000;

type ExperimentRow = typeof experiments.$inferSelect;
type VariantRow = typeof variants.$inferSelect;

interface VariantInput {
  key: string;
  name: string;
  share: number;
  payload: unknown;
  is_control: boolean;
}

interface CreateExperimentInput {
  layer_id: string;
  name: string;
  traffic_share: number;
  unallocated?: UnallocatedMode;
  variants: VariantInput[];
}

interface UpdateExperimentInput {
  id: string;
  name?: string;
  traffic_share?: number;
  unallocated?: UnallocatedMode;
  variants?: VariantInput[];
}

interface ExperimentVersionSummary {
  version: number;
  changeSummary: string;
  createdAt: Date;
}

const variantSchema = z.object({
  key: z.string().trim().min(1).max(32),
  name: z.string().trim().min(1).max(64),
  share: z.number().min(0).max(1),
  // Required by zod v4 (unknown still rejects a missing key); any JSON value
  // is already guaranteed by the request body parser.
  payload: z.unknown(),
  is_control: z.boolean(),
});

const variantsSchema = z.array(variantSchema).min(2).max(10);

const trafficShareSchema = z.number().min(0).max(1);

const createInputSchema = z.object({
  layer_id: z.string(),
  name: z.string().trim().min(1).max(128),
  traffic_share: trafficShareSchema,
  unallocated: z.enum(["control", "none"]).optional(),
  variants: variantsSchema,
});

const updateInputSchema = z
  .object({
    id: z.string(),
    name: z.string().trim().min(1).max(128).optional(),
    traffic_share: trafficShareSchema.optional(),
    unallocated: z.enum(["control", "none"]).optional(),
    variants: variantsSchema.optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.traffic_share !== undefined ||
      value.unallocated !== undefined ||
      value.variants !== undefined,
    { message: "at least one field must be provided" },
  );

const statusInputSchema = z.object({ id: z.string() });

const conclusionDecisionSchema = z
  .object({
    type: z.enum(["rollout", "rollback", "extend"]),
    variant_key: z.string().trim().min(1).max(32).optional(),
    reason: z.string().trim().min(1).max(500),
  })
  .superRefine((decision, ctx) => {
    if (decision.type === "rollout" && decision.variant_key === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["variant_key"],
        message: "rollout decisions require a variant_key",
      });
    }
  });

type ConclusionDecision = z.infer<typeof conclusionDecisionSchema>;

const concludeInputSchema = z.object({
  id: z.string(),
  decision: conclusionDecisionSchema,
});

type StatusAction = "start" | "pause" | "resume" | "conclude" | "archive";

/** Every status action is a single table-driven edge in the state machine. */
const STATUS_TRANSITIONS: Record<
  StatusAction,
  { from: ExperimentStatus[]; to: ExperimentStatus }
> = {
  start: { from: ["draft"], to: "running" },
  pause: { from: ["running"], to: "paused" },
  resume: { from: ["paused"], to: "running" },
  conclude: { from: ["running", "paused"], to: "concluded" },
  archive: { from: ["concluded"], to: "archived" },
};

interface ExperimentStatusOutput {
  id: string;
  status: ExperimentStatus;
  configVersion: number;
}

interface TransitionOptions {
  /** Runs after the status guard but before anything is written. */
  guard?: (experiment: ExperimentRow, variantRows: VariantRow[]) => void;
  /** Full replacement for `decision`; omitted leaves the current value. */
  decision?: ConclusionDecision;
  changeSummary?: (from: ExperimentStatus, to: ExperimentStatus) => string;
}

function requireUserId(ctx: ActionContext): string {
  if (ctx.actor.userId === null) {
    throw new ActionError(401, "unauthorized");
  }
  return ctx.actor.userId;
}

function invalidParams(message: string, path: Array<string | number>): never {
  throw new ActionError(400, "invalid_params", [
    { code: "custom", path, message },
  ]);
}

/**
 * Enforce the per-experiment variant invariants that the schema cannot fully
 * express: exactly one control, experiment-unique keys, and shares summing to 1.
 */
function assertVariantSet(variantsInput: VariantInput[]): void {
  const controls = variantsInput.filter((variant) => variant.is_control).length;
  if (controls !== 1) {
    invalidParams(
      "exactly one control variant is required",
      ["variants"],
    );
  }

  const seen = new Set<string>();
  for (const variant of variantsInput) {
    if (seen.has(variant.key)) {
      invalidParams(`duplicate variant key: ${variant.key}`, [
        "variants",
      ]);
    }
    seen.add(variant.key);
  }

  const total = variantsInput.reduce((sum, variant) => sum + variant.share, 0);
  if (Math.abs(total - 1) > SHARE_TOLERANCE) {
    invalidParams("variant shares must sum to 1", ["variants"]);
  }
}

/** `round(share * 10000)` buckets; a zero-bucket experiment is meaningless. */
function rangeSizeFor(trafficShare: number): number {
  const size = Math.round(trafficShare * BUCKET_COUNT);
  if (!Number.isInteger(size) || size <= 0 || size > BUCKET_COUNT) {
    invalidParams("traffic_share must allocate at least one bucket", [
      "traffic_share",
    ]);
  }
  return size;
}

/** A prepared statement that can be composed into an atomic unit of work. */
type BatchStatement = BatchItem<"sqlite">;

/**
 * The layer's allocation counter. Allocation reads it *before* the occupancy
 * snapshot (seqlock order): a competing allocation commits its rows and bumps
 * the counter atomically, so anything that lands after this read invalidates
 * the guard and the write is rejected instead of overlapping.
 */
async function layerAllocationVersion(
  ctx: ActionContext,
  layerId: string,
): Promise<number> {
  const [row] = await ctx.db
    .select({ version: layers.allocationVersion })
    .from(layers)
    .where(
      and(eq(layers.id, layerId), eq(layers.tenantId, ctx.actor.tenantId)),
    )
    .limit(1);
  if (row === undefined) {
    throw new ActionError(404, "not_found");
  }
  return row.version;
}

/**
 * Ranges occupied in a layer. Archived experiments have released their range
 * (their record is retained for history), so they never block allocation.
 */
async function occupiedRanges(
  ctx: ActionContext,
  layerId: string,
  excludeExperimentId?: string,
): Promise<Array<[number, number]>> {
  const conditions = [
    eq(experiments.tenantId, ctx.actor.tenantId),
    eq(experiments.layerId, layerId),
    ne(experiments.status, "archived"),
  ];
  if (excludeExperimentId !== undefined) {
    conditions.push(ne(experiments.id, excludeExperimentId));
  }

  const rows = await ctx.db
    .select({ start: experiments.rangeStart, end: experiments.rangeEnd })
    .from(experiments)
    .where(and(...conditions));

  return rows.map((row) => [row.start, row.end]);
}

function serializeVariant(variant: VariantRow) {
  return {
    id: variant.id,
    key: variant.key,
    name: variant.name,
    payload: variant.payload,
    subStart: variant.subStart,
    subEnd: variant.subEnd,
    isControl: variant.isControl,
  };
}

function serializeExperiment(experiment: ExperimentRow) {
  return {
    id: experiment.id,
    layerId: experiment.layerId,
    name: experiment.name,
    status: experiment.status,
    rangeStart: experiment.rangeStart,
    rangeEnd: experiment.rangeEnd,
    unallocated: experiment.unallocated,
    decision: experiment.decision,
    createdBy: experiment.createdBy,
    createdAt: experiment.createdAt,
  };
}

/** Full `{ experiment, variants }` JSON snapshot for a config version. */
function buildSnapshot(experiment: ExperimentRow, variantRows: VariantRow[]) {
  return {
    experiment: {
      ...serializeExperiment(experiment),
      createdAt: experiment.createdAt.toISOString(),
    },
    variants: variantRows.map(serializeVariant),
  };
}

async function loadVariants(
  ctx: ActionContext,
  experimentId: string,
): Promise<VariantRow[]> {
  return ctx.db
    .select()
    .from(variants)
    .where(eq(variants.experimentId, experimentId))
    .orderBy(variants.subStart, variants.id);
}

/** Next config version is one above the experiment's current maximum. */
async function nextConfigVersion(
  ctx: ActionContext,
  experimentId: string,
): Promise<number> {
  const [row] = await ctx.db
    .select({ version: sql<number | null>`max(${configVersions.version})` })
    .from(configVersions)
    .where(eq(configVersions.experimentId, experimentId));
  return (row?.version ?? 0) + 1;
}

async function loadExperiment(
  ctx: ActionContext,
  id: string,
): Promise<ExperimentRow> {
  // Scope by tenant so a cross-tenant id is indistinguishable from unknown.
  const [experiment] = await ctx.db
    .select()
    .from(experiments)
    .where(
      and(
        eq(experiments.id, id),
        eq(experiments.tenantId, ctx.actor.tenantId),
      ),
    )
    .limit(1);

  if (experiment === undefined) {
    throw new ActionError(404, "not_found");
  }
  return experiment;
}

export const createExperiment = defineAction<
  CreateExperimentInput,
  { id: string; rangeStart: number; rangeEnd: number; configVersion: 1 }
>({
  name: "experiment.create",
  description:
    "Create a draft experiment in a layer, allocating its bucket range and initial variants.",
  input: createInputSchema,
  permission: experimentWritePermission,
  trustDefault: "confirm",
  audit: { entity: "experiment", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const tenantId = ctx.actor.tenantId;
    const createdBy = requireUserId(ctx);

    const [layer] = await ctx.db
      .select({ id: layers.id, allocationVersion: layers.allocationVersion })
      .from(layers)
      .where(
        and(eq(layers.id, input.layer_id), eq(layers.tenantId, tenantId)),
      )
      .limit(1);
    if (layer === undefined) {
      throw new ActionError(404, "not_found");
    }

    assertVariantSet(input.variants);
    const size = rangeSizeFor(input.traffic_share);

    const range = findFreeRange(
      await occupiedRanges(ctx, layer.id),
      size,
    );
    if (range === null) {
      throw new ActionError(409, "layer_full");
    }
    const [rangeStart, rangeEnd] = range;

    const subRangesForVariants = subRanges(
      range,
      input.variants.map((variant) => variant.share),
    );
    const now = new Date();
    const experimentId = crypto.randomUUID();

    const experimentRow: ExperimentRow = {
      id: experimentId,
      tenantId,
      layerId: layer.id,
      name: input.name,
      status: "draft",
      rangeStart,
      rangeEnd,
      unallocated: input.unallocated ?? "control",
      decision: null,
      createdBy,
      createdAt: now,
    };
    const variantRows: VariantRow[] = input.variants.map((variant, index) => ({
      id: crypto.randomUUID(),
      experimentId,
      key: variant.key,
      name: variant.name,
      payload: variant.payload,
      subStart: subRangesForVariants[index]![0],
      subEnd: subRangesForVariants[index]![1],
      isControl: variant.is_control,
    }));

    // A draft holds its range immediately. The whole write is one atomic unit
    // of work: the experiment row is inserted only while the layer version still
    // matches the value read above, the children follow that row, and the final
    // counter bump is the canonical optimistic guard. A lost race inserts
    // nothing and surfaces as 409 allocation_conflict, so ranges never overlap.
    // Each raw `SELECT` lists values in the schema's column order (drizzle
    // derives the insert column list from the table definition).
    const createdAt = Math.floor(now.getTime() / 1000);
    const results = await ctx.db.unitOfWork((tx) => [
      tx.insert(experiments).select(sql`
        SELECT
          ${experimentId}, ${tenantId}, ${layer.id}, ${input.name}, 'draft',
          ${rangeStart}, ${rangeEnd}, ${experimentRow.unallocated}, NULL,
          ${createdBy}, ${createdAt}
        WHERE EXISTS (
          SELECT 1 FROM layers
          WHERE id = ${layer.id}
            AND tenant_id = ${tenantId}
            AND allocation_version = ${layer.allocationVersion}
        )
      `),
      ...variantRows.map((variant) =>
        tx.insert(variants).select(sql`
          SELECT
            ${variant.id}, ${experimentId}, ${variant.key}, ${variant.name},
            ${JSON.stringify(variant.payload)}, ${variant.subStart},
            ${variant.subEnd}, ${variant.isControl ? 1 : 0}
          WHERE EXISTS (
            SELECT 1 FROM experiments
            WHERE id = ${experimentId} AND tenant_id = ${tenantId}
          )
        `),
      ),
      tx.insert(configVersions).select(sql`
        SELECT
          ${crypto.randomUUID()}, ${experimentId}, 1, 'initial',
          ${JSON.stringify(buildSnapshot(experimentRow, variantRows))},
          ${createdAt}
        WHERE EXISTS (
          SELECT 1 FROM experiments
          WHERE id = ${experimentId} AND tenant_id = ${tenantId}
        )
      `),
      tx
        .update(layers)
        .set({ allocationVersion: sql`${layers.allocationVersion} + 1` })
        .where(
          and(
            eq(layers.id, layer.id),
            eq(layers.tenantId, tenantId),
            eq(layers.allocationVersion, layer.allocationVersion),
          ),
        ),
    ]);

    const [allocation, ...tail] = results;
    const bump = tail[tail.length - 1]!;
    if (allocation.changes === 0 || bump.changes === 0) {
      throw new ActionError(409, "allocation_conflict");
    }

    return { id: experimentId, rangeStart, rangeEnd, configVersion: 1 };
  },
});

export const listExperiments = defineAction({
  name: "experiment.list",
  description:
    "List experiments with their variants and current config version, optionally filtered by layer.",
  input: z.object({ layer_id: z.string().optional() }),
  permission: experimentReadPermission,
  trustDefault: "auto",
  audit: { entity: "experiment", mode: "summary" },
  handler: async (ctx, input) => {
    const conditions = [eq(experiments.tenantId, ctx.actor.tenantId)];
    if (input.layer_id !== undefined) {
      conditions.push(eq(experiments.layerId, input.layer_id));
    }

    const rows = await ctx.db
      .select()
      .from(experiments)
      .where(and(...conditions))
      .orderBy(experiments.createdAt, experiments.id);
    if (rows.length === 0) return [];

    const experimentIds = rows.map((row) => row.id);
    const variantRows = await ctx.db
      .select()
      .from(variants)
      .where(inArray(variants.experimentId, experimentIds))
      .orderBy(variants.subStart, variants.id);
    const versionRows = await ctx.db
      .select({
        experimentId: configVersions.experimentId,
        version: sql<number | null>`max(${configVersions.version})`,
      })
      .from(configVersions)
      .where(inArray(configVersions.experimentId, experimentIds))
      .groupBy(configVersions.experimentId);
    // v1 keeps one snapshot per experiment; ordering newest-first makes the
    // compact alert subset deterministic even if a legacy row slips through.
    const snapshotRows = await ctx.db
      .select({
        experimentId: reportSnapshots.experimentId,
        alerts: reportSnapshots.alerts,
      })
      .from(reportSnapshots)
      .where(inArray(reportSnapshots.experimentId, experimentIds))
      .orderBy(desc(reportSnapshots.computedAt));

    const variantsByExperiment = new Map<string, VariantRow[]>();
    for (const variant of variantRows) {
      const list = variantsByExperiment.get(variant.experimentId) ?? [];
      list.push(variant);
      variantsByExperiment.set(variant.experimentId, list);
    }

    const currentVersion = new Map<string, number>();
    for (const row of versionRows) {
      currentVersion.set(row.experimentId, row.version ?? 0);
    }

    const alertsByExperiment = new Map<string, ReportAlert[]>();
    for (const snapshot of snapshotRows) {
      if (!alertsByExperiment.has(snapshot.experimentId)) {
        alertsByExperiment.set(
          snapshot.experimentId,
          (snapshot.alerts ?? []) as ReportAlert[],
        );
      }
    }

    return rows.map((row) => ({
      ...serializeExperiment(row),
      configVersion: currentVersion.get(row.id) ?? 0,
      variants: (variantsByExperiment.get(row.id) ?? []).map(serializeVariant),
      // Snapshot alerts drive the list warning badges; a never-refreshed
      // experiment simply has no markers until the next refresh/cron pass.
      alerts: alertsByExperiment.get(row.id) ?? [],
    }));
  },
});

export const getExperiment = defineAction({
  name: "experiment.get",
  description:
    "Get one experiment with its variants, attached metrics, current config version, and version history.",
  input: z.object({ id: z.string() }),
  permission: experimentReadPermission,
  trustDefault: "auto",
  audit: { entity: "experiment", mode: "summary" },
  handler: async (ctx, input) => {
    const experiment = await loadExperiment(ctx, input.id);
    const variantRows = await loadVariants(ctx, experiment.id);
    const versions: ExperimentVersionSummary[] = await ctx.db
      .select({
        version: configVersions.version,
        changeSummary: configVersions.changeSummary,
        createdAt: configVersions.createdAt,
      })
      .from(configVersions)
      .where(eq(configVersions.experimentId, experiment.id))
      .orderBy(desc(configVersions.version));

    // The metrics block is pinned to snake_case for the M4 report page. Order
    // the primary first, then by attach time, so the page renders deterministically.
    const metricLinks = await ctx.db
      .select({
        metricId: experimentMetrics.metricId,
        name: metricDefinitions.name,
        aggregation: metricDefinitions.aggregation,
        direction: metricDefinitions.direction,
        isGuardrail: metricDefinitions.isGuardrail,
        isPrimary: experimentMetrics.isPrimary,
      })
      .from(experimentMetrics)
      .innerJoin(
        metricDefinitions,
        eq(experimentMetrics.metricId, metricDefinitions.id),
      )
      .where(
        and(
          eq(experimentMetrics.experimentId, experiment.id),
          eq(metricDefinitions.tenantId, ctx.actor.tenantId),
        ),
      )
      .orderBy(
        desc(experimentMetrics.isPrimary),
        experimentMetrics.createdAt,
        experimentMetrics.metricId,
      );

    return {
      ...serializeExperiment(experiment),
      configVersion: versions[0]?.version ?? 0,
      variants: variantRows.map(serializeVariant),
      metrics: metricLinks.map((link) => ({
        metric_id: link.metricId,
        name: link.name,
        aggregation: link.aggregation,
        direction: link.direction,
        is_guardrail: link.isGuardrail,
        is_primary: link.isPrimary,
      })),
      versions,
    };
  },
});

export const updateExperiment = defineAction<
  UpdateExperimentInput,
  { id: string; configVersion: number; rangeStart: number; rangeEnd: number }
>({
  name: "experiment.update",
  description:
    "Update a draft or paused experiment (name, traffic share, unallocated mode, variants) and record a new config version.",
  input: updateInputSchema,
  permission: experimentWritePermission,
  trustDefault: "confirm",
  audit: { entity: "experiment", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const experiment = await loadExperiment(ctx, input.id);
    if (experiment.status !== "draft" && experiment.status !== "paused") {
      throw new ActionError(409, "experiment_locked");
    }

    if (input.variants !== undefined) {
      assertVariantSet(input.variants);
    }

    const changes: string[] = [];
    let rangeStart = experiment.rangeStart;
    let rangeEnd = experiment.rangeEnd;
    let rangeChanged = false;
    let layerVersion: number | null = null;

    if (input.traffic_share !== undefined) {
      const size = rangeSizeFor(input.traffic_share);
      const currentSize = experiment.rangeEnd - experiment.rangeStart;
      if (size !== currentSize) {
        // Read the version before the occupancy snapshot (seqlock order): a
        // competing allocation that lands after this read bumps the counter and
        // makes the guarded write below fail instead of overlapping.
        layerVersion = await layerAllocationVersion(ctx, experiment.layerId);
        // Exclude this experiment from the occupancy map: it is moving, and its
        // old range must not block its new one.
        const range = findFreeRange(
          await occupiedRanges(ctx, experiment.layerId, experiment.id),
          size,
        );
        if (range === null) {
          throw new ActionError(409, "layer_full");
        }
        const [nextStart, nextEnd] = range;
        changes.push(
          `traffic_share ${currentSize / BUCKET_COUNT} → ${size / BUCKET_COUNT} ` +
            `(range ${experiment.rangeStart}..${experiment.rangeEnd} → ${nextStart}..${nextEnd})`,
        );
        rangeStart = nextStart;
        rangeEnd = nextEnd;
        rangeChanged = true;
      } else {
        changes.push(`traffic_share → ${size / BUCKET_COUNT}`);
      }
    }

    if (input.name !== undefined && input.name !== experiment.name) {
      changes.push(`name → ${input.name}`);
    }
    if (
      input.unallocated !== undefined &&
      input.unallocated !== experiment.unallocated
    ) {
      changes.push(`unallocated → ${input.unallocated}`);
    }

    const currentVariants = await loadVariants(ctx, experiment.id);
    let variantRows: VariantRow[];
    let variantsChanged = false;

    if (input.variants !== undefined) {
      if (!rangeChanged) {
        // Variant sub-ranges are absolute bucket coordinates, so they are only
        // valid for the exact range they were computed against. A concurrent
        // structural update can move the experiment after the initial read
        // above; re-read under the same seqlock order as the allocation path
        // (version first, then data) so either we pick up the committed range
        // or the guarded batch below fails with allocation_conflict.
        layerVersion = await layerAllocationVersion(ctx, experiment.layerId);
        const [current] = await ctx.db
          .select({
            rangeStart: experiments.rangeStart,
            rangeEnd: experiments.rangeEnd,
          })
          .from(experiments)
          .where(
            and(
              eq(experiments.id, experiment.id),
              eq(experiments.tenantId, ctx.actor.tenantId),
            ),
          )
          .limit(1);
        if (current === undefined) {
          throw new ActionError(404, "not_found");
        }
        rangeStart = current.rangeStart;
        rangeEnd = current.rangeEnd;
      }

      const ranges = subRanges(
        [rangeStart, rangeEnd],
        input.variants.map((variant) => variant.share),
      );
      variantRows = input.variants.map((variant, index) => ({
        id: crypto.randomUUID(),
        experimentId: experiment.id,
        key: variant.key,
        name: variant.name,
        payload: variant.payload,
        subStart: ranges[index]![0],
        subEnd: ranges[index]![1],
        isControl: variant.is_control,
      }));
      variantsChanged = true;
      changes.push("variants");
    } else if (rangeChanged && currentVariants.length > 0) {
      // Preserve the existing variant proportions while re-tiling the new range.
      const currentLength = experiment.rangeEnd - experiment.rangeStart;
      const shares = currentVariants.map(
        (variant) => (variant.subEnd - variant.subStart) / currentLength,
      );
      const ranges = subRanges([rangeStart, rangeEnd], shares);
      variantRows = currentVariants.map((variant, index) => ({
        ...variant,
        subStart: ranges[index]![0],
        subEnd: ranges[index]![1],
      }));
      variantsChanged = true;
      changes.push("variant sub-ranges recomputed for the new range");
    } else {
      variantRows = currentVariants;
    }

    const now = new Date();
    const version = await nextConfigVersion(ctx, experiment.id);
    const updatedExperiment: ExperimentRow = {
      ...experiment,
      name: input.name ?? experiment.name,
      unallocated: input.unallocated ?? experiment.unallocated,
      rangeStart,
      rangeEnd,
    };

    // Writes that depend on the allocation snapshot (the range and/or the
    // absolute variant sub-ranges) share one predicate, so a concurrent status
    // transition (start/pause/conclude) or layer allocation turns the whole
    // guarded batch into no-ops instead of letting the check-then-act race
    // land. The experiment row update carries the same predicate plus the
    // version slot, which makes results[0] the signal that the guarded batch
    // lost the race.
    const tenantId = ctx.actor.tenantId;
    const statusGuard = sql`EXISTS (
      SELECT 1 FROM experiments
      WHERE id = ${experiment.id}
        AND tenant_id = ${tenantId}
        AND status IN ('draft', 'paused')
    )`;
    const allocationGuarded = rangeChanged || input.variants !== undefined;
    // The version is read whenever the range or the variant sub-ranges move;
    // `-1` can never match a real counter and keeps the SQL free of null binds
    // if that ever changes.
    const guardVersion = layerVersion ?? -1;
    // Two racing writers read the same max(version) and compute the same next
    // version. Claiming the slot is part of every write below, so only one can
    // commit and the loser becomes a clean 409 instead of a unique-index 500.
    const versionGuard = sql`NOT EXISTS (
      SELECT 1 FROM config_versions
      WHERE experiment_id = ${experiment.id}
        AND version = ${version}
    )`;
    const allocationGuard = allocationGuarded
      ? sql`${statusGuard} AND EXISTS (
          SELECT 1 FROM layers
          WHERE id = ${experiment.layerId}
            AND tenant_id = ${tenantId}
            AND allocation_version = ${guardVersion}
        ) AND ${versionGuard}`
      : sql`${statusGuard} AND ${versionGuard}`;

    const updateConditions = [
      eq(experiments.id, experiment.id),
      eq(experiments.tenantId, tenantId),
      inArray(experiments.status, ["draft", "paused"]),
      versionGuard,
    ];
    if (allocationGuarded) {
      updateConditions.push(
        sql`EXISTS (
          SELECT 1 FROM layers
          WHERE id = ${experiment.layerId}
            AND tenant_id = ${tenantId}
            AND allocation_version = ${guardVersion}
        )`,
      );
    }

    const results = await ctx.db.unitOfWork((tx) => {
      const statements: BatchStatement[] = [
        tx
          .update(experiments)
          .set(
            // A non-structural edit must not re-write range columns: they were
            // read earlier and may have moved in the meantime, which would
            // resurrect a stale range over a competing allocation.
            rangeChanged
              ? {
                  name: updatedExperiment.name,
                  unallocated: updatedExperiment.unallocated,
                  rangeStart,
                  rangeEnd,
                }
              : {
                  name: updatedExperiment.name,
                  unallocated: updatedExperiment.unallocated,
                },
          )
          .where(and(...updateConditions)),
      ];

      if (variantsChanged) {
        statements.push(
          tx
            .delete(variants)
            .where(
              and(eq(variants.experimentId, experiment.id), allocationGuard),
            ),
        );
        for (const variant of variantRows) {
          statements.push(
            tx.insert(variants).select(sql`
              SELECT
                ${variant.id}, ${experiment.id}, ${variant.key}, ${variant.name},
                ${JSON.stringify(variant.payload)}, ${variant.subStart},
                ${variant.subEnd}, ${variant.isControl ? 1 : 0}
              WHERE ${allocationGuard}
            `),
          );
        }
      }

      const versionId = crypto.randomUUID();
      statements.push(
        tx.insert(configVersions).select(sql`
          SELECT
            ${versionId}, ${experiment.id}, ${version},
            ${changes.length > 0 ? changes.join("; ") : "updated"},
            ${JSON.stringify(buildSnapshot(updatedExperiment, variantRows))},
            ${Math.floor(now.getTime() / 1000)}
          WHERE ${allocationGuard}
        `),
      );

      if (rangeChanged) {
        // The layer version bump must only happen when this batch also recorded
        // its config version: a lost race must not burn an allocation version and
        // make every later writer look like an allocation conflict. Checking the
        // per-batch version row id proves the insert above landed (a competing
        // writer would have inserted its own id at a different slot).
        statements.push(
          tx
            .update(layers)
            .set({ allocationVersion: sql`${layers.allocationVersion} + 1` })
            .where(
              and(
                eq(layers.id, experiment.layerId),
                eq(layers.tenantId, tenantId),
                eq(layers.allocationVersion, guardVersion),
                statusGuard,
                sql`EXISTS (
                  SELECT 1 FROM config_versions WHERE id = ${versionId}
                )`,
              ),
            ),
        );
      }

      return statements;
    });

    if (results[0]!.changes === 0) {
      // Nothing was written. Distinguish a lost allocation race from the
      // experiment leaving draft/paused (or disappearing) after the read.
      if (allocationGuarded) {
        const [currentLayer] = await ctx.db
          .select({ version: layers.allocationVersion })
          .from(layers)
          .where(
            and(
              eq(layers.id, experiment.layerId),
              eq(layers.tenantId, tenantId),
            ),
          )
          .limit(1);
        if (currentLayer === undefined) {
          throw new ActionError(404, "not_found");
        }
        if (currentLayer.version !== layerVersion) {
          throw new ActionError(409, "allocation_conflict");
        }
      }

      const [current] = await ctx.db
        .select({ status: experiments.status })
        .from(experiments)
        .where(
          and(
            eq(experiments.id, experiment.id),
            eq(experiments.tenantId, tenantId),
          ),
        )
        .limit(1);
      if (current === undefined) {
        throw new ActionError(404, "not_found");
      }
      throw new ActionError(409, "experiment_locked");
    }

    return {
      id: experiment.id,
      configVersion: version,
      rangeStart,
      rangeEnd,
    };
  },
});

export const deleteExperiment = defineAction({
  name: "experiment.delete",
  description:
    "Delete a draft or archived experiment, cascading its variants, config versions, metric links, and rollups.",
  input: z.object({ id: z.string() }),
  permission: experimentWritePermission,
  trustDefault: "confirm",
  // The default detail audit records `{ input: { id } }`, so the experiment id
  // is captured even though the output only carries `{ ok: true }`.
  audit: { entity: "experiment" },
  handler: async (ctx, input) => {
    const experiment = await loadExperiment(ctx, input.id);

    // Drafts are disposable; archived experiments are retained history that an
    // admin may explicitly purge. Everything else must be archived first.
    if (experiment.status !== "draft" && experiment.status !== "archived") {
      throw new ActionError(409, "invalid_status");
    }

    // The cascade is one atomic batch whose child deletes only run while the
    // experiment is still draft/archived, and whose final delete repeats the
    // status predicate. A concurrent start/pause/conclude between the read
    // above and the batch therefore leaves every row untouched.
    const tenantId = ctx.actor.tenantId;
    const deleteGuard = sql`EXISTS (
      SELECT 1 FROM experiments
      WHERE id = ${experiment.id}
        AND tenant_id = ${tenantId}
        AND status IN ('draft', 'archived')
    )`;

    const results = await ctx.db.unitOfWork((tx) => [
      tx
        .delete(rollups)
        .where(and(eq(rollups.experimentId, experiment.id), deleteGuard)),
      // `rollup_facts` is the dimensional measurement table; it references the
      // experiment and metric definitions, so it must go before either. Shared
      // `dimension_sets` rows are deliberately left in place.
      tx
        .delete(rollupFacts)
        .where(and(eq(rollupFacts.experimentId, experiment.id), deleteGuard)),
      tx
        .delete(experimentMetrics)
        .where(and(eq(experimentMetrics.experimentId, experiment.id), deleteGuard)),
      tx
        .delete(variants)
        .where(and(eq(variants.experimentId, experiment.id), deleteGuard)),
      tx
        .delete(configVersions)
        .where(and(eq(configVersions.experimentId, experiment.id), deleteGuard)),
      tx
        .delete(experiments)
        .where(
          and(
            eq(experiments.id, experiment.id),
            eq(experiments.tenantId, tenantId),
            inArray(experiments.status, ["draft", "archived"]),
          ),
        ),
    ]);

    if (results[results.length - 1]!.changes === 0) {
      // No row deleted: distinguish "row vanished" (404) from "status moved"
      // (409) with a follow-up read.
      const [current] = await ctx.db
        .select({ status: experiments.status })
        .from(experiments)
        .where(
          and(
            eq(experiments.id, experiment.id),
            eq(experiments.tenantId, tenantId),
          ),
        )
        .limit(1);
      if (current === undefined) {
        throw new ActionError(404, "not_found");
      }
      throw new ActionError(409, "invalid_status");
    }

    return { ok: true };
  },
});

/** A failed readiness/transition guard is always a 409 invalid_status. */
function invalidStatus(message: string): never {
  const error = new ActionError(409, "invalid_status");
  // The API envelope only carries the code; keep the reason for server logs.
  error.message = message;
  throw error;
}

/**
 * The start precondition: an allocated (non-empty) range and a complete,
 * resolvable variant set. Shares are derived from stored sub-ranges, because
 * those are exactly what the resolver will use once the experiment runs.
 */
function assertStartable(
  experiment: ExperimentRow,
  variantRows: VariantRow[],
): void {
  const rangeSize = experiment.rangeEnd - experiment.rangeStart;
  if (rangeSize <= 0) {
    invalidStatus("experiment range must be allocated before start");
  }
  if (variantRows.length < 2) {
    invalidStatus("start requires at least two variants");
  }

  const controls = variantRows.filter((variant) => variant.isControl).length;
  if (controls !== 1) {
    invalidStatus("start requires exactly one control variant");
  }

  const covered = variantRows.reduce(
    (sum, variant) => sum + (variant.subEnd - variant.subStart),
    0,
  );
  if (Math.abs(covered - rangeSize) > SHARE_TOLERANCE) {
    invalidStatus("variant shares must sum to 1");
  }
}

/** A rollout decision must name a variant that belongs to the experiment. */
function assertRolloutVariant(
  decision: ConclusionDecision,
  variantRows: VariantRow[],
): void {
  if (decision.type !== "rollout") return;
  if (!variantRows.some((variant) => variant.key === decision.variant_key)) {
    invalidParams(
      "rollout variant_key must reference a variant in this experiment",
      ["decision", "variant_key"],
    );
  }
}

/**
 * Single table-driven status transition. Guards run before any write, then the
 * experiment row and its new config version (with a full snapshot) land in one
 * batch so a transition can never be observed without its version.
 */
async function transitionExperiment(
  ctx: ActionContext,
  id: string,
  action: StatusAction,
  options: TransitionOptions = {},
): Promise<ExperimentStatusOutput> {
  const experiment = await loadExperiment(ctx, id);
  const rule = STATUS_TRANSITIONS[action];
  if (!rule.from.includes(experiment.status)) {
    invalidStatus(
      `${action} is not allowed from status ${experiment.status}`,
    );
  }

  const variantRows = await loadVariants(ctx, experiment.id);
  options.guard?.(experiment, variantRows);

  const decision =
    options.decision === undefined ? experiment.decision : options.decision;
  const updated: ExperimentRow = {
    ...experiment,
    status: rule.to,
    decision,
  };
  const version = await nextConfigVersion(ctx, experiment.id);
  const changeSummary = options.changeSummary
    ? options.changeSummary(experiment.status, rule.to)
    : `status ${experiment.status} → ${rule.to}`;

  // Every write is conditional on the source status this edge was read from,
  // so a competing transition that commits after the read above turns the
  // whole batch into no-ops instead of both transitions landing. The version
  // slot is part of the same predicate: two racing writers compute the same
  // next version, and only the first may claim it. The row update runs first
  // so the version insert can guard on the status it just committed.
  const tenantId = ctx.actor.tenantId;
  const versionGuard = sql`NOT EXISTS (
    SELECT 1 FROM config_versions
    WHERE experiment_id = ${experiment.id}
      AND version = ${version}
  )`;

  const results = await ctx.db.unitOfWork((tx) => [
    tx
      .update(experiments)
      .set({ status: rule.to, decision })
      .where(
        and(
          eq(experiments.id, experiment.id),
          eq(experiments.tenantId, tenantId),
          inArray(experiments.status, rule.from),
          versionGuard,
        ),
      ),
    tx.insert(configVersions).select(sql`
      SELECT
        ${crypto.randomUUID()}, ${experiment.id}, ${version},
        ${changeSummary}, ${JSON.stringify(buildSnapshot(updated, variantRows))},
        ${Math.floor(Date.now() / 1000)}
      WHERE EXISTS (
        SELECT 1 FROM experiments
        WHERE id = ${experiment.id}
          AND tenant_id = ${tenantId}
          AND status = ${rule.to}
      ) AND ${versionGuard}
    `),
  ]);

  if (results[0]!.changes === 0) {
    // Nothing was written. Distinguish "row vanished" (404) from "another
    // transition won the race" (409) with a follow-up read.
    const [current] = await ctx.db
      .select({ status: experiments.status })
      .from(experiments)
      .where(
        and(
          eq(experiments.id, experiment.id),
          eq(experiments.tenantId, tenantId),
        ),
      )
      .limit(1);
    if (current === undefined) {
      throw new ActionError(404, "not_found");
    }
    throw new ActionError(409, "invalid_status");
  }

  return { id: experiment.id, status: rule.to, configVersion: version };
}

export const startExperiment = defineAction<
  z.infer<typeof statusInputSchema>,
  ExperimentStatusOutput
>({
  name: "experiment.start",
  description:
    "Start a draft experiment after validating its variant set and allocated range.",
  input: statusInputSchema,
  permission: experimentWritePermission,
  trustDefault: "confirm",
  audit: { entity: "experiment", entityId: (out) => out.id },
  handler: async (ctx, input) =>
    transitionExperiment(ctx, input.id, "start", { guard: assertStartable }),
});

export const pauseExperiment = defineAction<
  z.infer<typeof statusInputSchema>,
  ExperimentStatusOutput
>({
  name: "experiment.pause",
  description:
    "Pause a running experiment so it immediately stops participating in resolution.",
  input: statusInputSchema,
  permission: experimentWritePermission,
  trustDefault: "confirm",
  audit: { entity: "experiment", entityId: (out) => out.id },
  handler: async (ctx, input) =>
    transitionExperiment(ctx, input.id, "pause"),
});

export const resumeExperiment = defineAction<
  z.infer<typeof statusInputSchema>,
  ExperimentStatusOutput
>({
  name: "experiment.resume",
  description: "Resume a paused experiment, returning it to resolution.",
  input: statusInputSchema,
  permission: experimentWritePermission,
  trustDefault: "confirm",
  audit: { entity: "experiment", entityId: (out) => out.id },
  handler: async (ctx, input) =>
    transitionExperiment(ctx, input.id, "resume"),
});

export const concludeExperiment = defineAction<
  { id: string; decision: ConclusionDecision },
  ExperimentStatusOutput & { decision: ConclusionDecision }
>({
  name: "experiment.conclude",
  description:
    "Conclude a running or paused experiment with a rollout, rollback, or extend decision.",
  input: concludeInputSchema,
  permission: experimentWritePermission,
  trustDefault: "confirm",
  audit: { entity: "experiment", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const result = await transitionExperiment(ctx, input.id, "conclude", {
      guard: (_experiment, variantRows) =>
        assertRolloutVariant(input.decision, variantRows),
      decision: input.decision,
      changeSummary: () =>
        `concluded: ${input.decision.type}` +
        (input.decision.variant_key ? ` ${input.decision.variant_key}` : ""),
    });
    return { ...result, decision: input.decision };
  },
});

export const archiveExperiment = defineAction<
  z.infer<typeof statusInputSchema>,
  ExperimentStatusOutput
>({
  name: "experiment.archive",
  description:
    "Archive a concluded experiment, releasing its range while retaining its history.",
  input: statusInputSchema,
  permission: experimentWritePermission,
  trustDefault: "confirm",
  audit: { entity: "experiment", entityId: (out) => out.id },
  handler: async (ctx, input) =>
    transitionExperiment(ctx, input.id, "archive"),
});
