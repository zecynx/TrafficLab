import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { generateToken } from "../auth/crypto";
import {
  configVersions,
  experiments,
  layers,
  variants,
  type ExperimentStatus,
} from "../db/schema";
import {
  ActionError,
  defineAction,
  type ActionContext,
  type Permission,
} from "./types";

/** Layer writes are available to admins and experimenters. */
const layerWritePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter"],
};

/** Any authenticated tenant member may read layers. */
const layerReadPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
};

/** Salt length in hex characters; generated once when the layer is created. */
const SALT_LENGTH = 16;

export interface LayerExperiment {
  id: string;
  name: string;
  status: ExperimentStatus;
  rangeStart: number;
  rangeEnd: number;
}

const layerColumns = {
  id: layers.id,
  name: layers.name,
  salt: layers.salt,
  description: layers.description,
  createdAt: layers.createdAt,
};

const experimentColumns = {
  id: experiments.id,
  name: experiments.name,
  status: experiments.status,
  rangeStart: experiments.rangeStart,
  rangeEnd: experiments.rangeEnd,
};

/** Collect messages from an error and its nested causes (D1 wraps errors). */
function errorMessages(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      messages.push(current.message);
      current = (current as { cause?: unknown }).cause;
    } else if (typeof current === "object") {
      const record = current as { message?: unknown; cause?: unknown };
      if (typeof record.message === "string") messages.push(record.message);
      current = record.cause;
    } else {
      messages.push(String(current));
      break;
    }
  }
  return messages.join(" | ");
}

/** True when the error (or a nested cause) is a D1 UNIQUE violation for a
 * `table.column` target (matched literally, not as a regular expression). */
function isUniqueViolation(error: unknown, target: string): boolean {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`UNIQUE constraint failed:\\s*${escaped}`, "i").test(
    errorMessages(error),
  );
}

/** Group a tenant's experiments by layer, ordered by range start. */
async function experimentsByLayer(
  ctx: ActionContext,
  layerIds: string[],
): Promise<Map<string, LayerExperiment[]>> {
  const grouped = new Map<string, LayerExperiment[]>();
  if (layerIds.length === 0) return grouped;

  const rows = await ctx.db
    .select({ layerId: experiments.layerId, ...experimentColumns })
    .from(experiments)
    .where(
      and(
        eq(experiments.tenantId, ctx.actor.tenantId),
        inArray(experiments.layerId, layerIds),
      ),
    )
    .orderBy(experiments.rangeStart);

  for (const { layerId, ...experiment } of rows) {
    const list = grouped.get(layerId) ?? [];
    list.push(experiment);
    grouped.set(layerId, list);
  }
  return grouped;
}

export const createLayer = defineAction<
  { name: string; description?: string },
  {
    id: string;
    name: string;
    salt: string;
    description: string | null;
    createdAt: Date;
  }
>({
  name: "layer.create",
  description: "Create an experiment layer in the current tenant.",
  input: z.object({
    name: z.string().trim().min(1).max(64),
    description: z.string().max(256).optional(),
  }),
  permission: layerWritePermission,
  trustDefault: "confirm",
  audit: { entity: "layer", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    try {
      const [created] = await ctx.db
        .insert(layers)
        .values({
          id: crypto.randomUUID(),
          tenantId: ctx.actor.tenantId,
          name: input.name,
          description: input.description ?? null,
          salt: generateToken().slice(0, SALT_LENGTH),
        })
        .returning(layerColumns);

      if (created === undefined) {
        throw new Error("layer insert returned no row");
      }
      return created;
    } catch (error) {
      // `(tenant_id, name)` is unique per tenant; any duplicate maps to 409.
      if (isUniqueViolation(error, "layers.tenant_id, layers.name")) {
        throw new ActionError(409, "layer_name_taken");
      }
      throw error;
    }
  },
});

export const listLayers = defineAction({
  name: "layer.list",
  description: "List the current tenant's layers with their experiment ranges.",
  input: z.object({}),
  permission: layerReadPermission,
  trustDefault: "auto",
  audit: { entity: "layer", mode: "summary" },
  handler: async (ctx) => {
    const rows = await ctx.db
      .select(layerColumns)
      .from(layers)
      .where(eq(layers.tenantId, ctx.actor.tenantId))
      .orderBy(layers.createdAt);

    const grouped = await experimentsByLayer(
      ctx,
      rows.map((row) => row.id),
    );

    return rows.map((row) => ({
      ...row,
      experiments: grouped.get(row.id) ?? [],
    }));
  },
});

export const getLayer = defineAction({
  name: "layer.get",
  description: "Get one layer and its experiment ranges by id.",
  input: z.object({ id: z.string() }),
  permission: layerReadPermission,
  trustDefault: "auto",
  audit: { entity: "layer", mode: "summary" },
  handler: async (ctx, input) => {
    // Scope by the actor's tenant so a cross-tenant or unknown id is
    // indistinguishable and maps uniformly to 404.
    const [layer] = await ctx.db
      .select(layerColumns)
      .from(layers)
      .where(
        and(
          eq(layers.id, input.id),
          eq(layers.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (layer === undefined) {
      throw new ActionError(404, "not_found");
    }

    const grouped = await experimentsByLayer(ctx, [layer.id]);
    return { ...layer, experiments: grouped.get(layer.id) ?? [] };
  },
});

export const deleteLayer = defineAction({
  name: "layer.delete",
  description: "Delete a layer that has no active experiments.",
  input: z.object({ id: z.string() }),
  permission: layerWritePermission,
  trustDefault: "confirm",
  audit: { entity: "layer" },
  handler: async (ctx, input) => {
    // Scope by the actor's tenant so a cross-tenant or unknown id is
    // indistinguishable and maps uniformly to 404.
    const [layer] = await ctx.db
      .select({ id: layers.id })
      .from(layers)
      .where(
        and(
          eq(layers.id, input.id),
          eq(layers.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (layer === undefined) {
      throw new ActionError(404, "not_found");
    }

    const existing = await ctx.db
      .select({ id: experiments.id, status: experiments.status })
      .from(experiments)
      .where(
        and(
          eq(experiments.layerId, input.id),
          eq(experiments.tenantId, ctx.actor.tenantId),
        ),
      );

    // Any non-archived experiment holds its range and blocks deletion.
    if (existing.some((experiment) => experiment.status !== "archived")) {
      throw new ActionError(409, "layer_in_use");
    }

    // Archived experiments still reference the layer, and the schema's foreign
    // keys are enforced, so their rows (and children) are removed with it.
    const archivedIds = existing.map((experiment) => experiment.id);
    const layerWhere = and(
      eq(layers.id, input.id),
      eq(layers.tenantId, ctx.actor.tenantId),
    );

    if (archivedIds.length > 0) {
      await ctx.db.batch([
        ctx.db.delete(variants).where(inArray(variants.experimentId, archivedIds)),
        ctx.db
          .delete(configVersions)
          .where(inArray(configVersions.experimentId, archivedIds)),
        ctx.db.delete(experiments).where(inArray(experiments.id, archivedIds)),
        ctx.db.delete(layers).where(layerWhere),
      ]);
    } else {
      await ctx.db.delete(layers).where(layerWhere);
    }

    return { ok: true };
  },
});
