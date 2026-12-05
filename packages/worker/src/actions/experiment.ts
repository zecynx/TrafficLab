import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { findFreeRange, subRanges } from "../bucketing/allocate";
import {
  configVersions,
  experiments,
  layers,
  variants,
  type UnallocatedMode,
} from "../db/schema";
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
      .select({ id: layers.id })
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

    // A draft holds its range immediately; the variant set, the experiment row,
    // and version 1 land atomically.
    await ctx.db.batch([
      ctx.db.insert(experiments).values(experimentRow),
      ctx.db.insert(variants).values(variantRows),
      ctx.db.insert(configVersions).values({
        id: crypto.randomUUID(),
        experimentId,
        version: 1,
        changeSummary: "initial",
        snapshot: buildSnapshot(experimentRow, variantRows),
        createdAt: now,
      }),
    ]);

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

    return rows.map((row) => ({
      ...serializeExperiment(row),
      configVersion: currentVersion.get(row.id) ?? 0,
      variants: (variantsByExperiment.get(row.id) ?? []).map(serializeVariant),
    }));
  },
});

export const getExperiment = defineAction({
  name: "experiment.get",
  description:
    "Get one experiment with its variants, current config version, and version history.",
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

    return {
      ...serializeExperiment(experiment),
      configVersion: versions[0]?.version ?? 0,
      variants: variantRows.map(serializeVariant),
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

    if (input.traffic_share !== undefined) {
      const size = rangeSizeFor(input.traffic_share);
      const currentSize = experiment.rangeEnd - experiment.rangeStart;
      if (size !== currentSize) {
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
    const versionRow = {
      id: crypto.randomUUID(),
      experimentId: experiment.id,
      version,
      changeSummary: changes.length > 0 ? changes.join("; ") : "updated",
      snapshot: buildSnapshot(updatedExperiment, variantRows),
      createdAt: now,
    };

    const updateRow = ctx.db
      .update(experiments)
      .set({
        name: updatedExperiment.name,
        unallocated: updatedExperiment.unallocated,
        rangeStart,
        rangeEnd,
      })
      .where(
        and(
          eq(experiments.id, experiment.id),
          eq(experiments.tenantId, ctx.actor.tenantId),
        ),
      );

    if (variantsChanged) {
      await ctx.db.batch([
        updateRow,
        ctx.db.delete(variants).where(eq(variants.experimentId, experiment.id)),
        ctx.db.insert(variants).values(variantRows),
        ctx.db.insert(configVersions).values(versionRow),
      ]);
    } else {
      await ctx.db.batch([
        updateRow,
        ctx.db.insert(configVersions).values(versionRow),
      ]);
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
    "Delete a draft or archived experiment, cascading its variants and config versions.",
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

    await ctx.db.batch([
      ctx.db.delete(variants).where(eq(variants.experimentId, experiment.id)),
      ctx.db
        .delete(configVersions)
        .where(eq(configVersions.experimentId, experiment.id)),
      ctx.db
        .delete(experiments)
        .where(
          and(
            eq(experiments.id, experiment.id),
            eq(experiments.tenantId, ctx.actor.tenantId),
          ),
        ),
    ]);

    return { ok: true };
  },
});
