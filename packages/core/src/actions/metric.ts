import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  experimentMetrics,
  experiments,
  metricDefinitions,
  rollups,
  type ExperimentStatus,
  type MetricAggregation,
  type MetricDirection,
} from "../db/schema";
import {
  ActionError,
  defineAction,
  type ActionContext,
  type Permission,
} from "./types";

/** Metric writes are available to admins and experimenters. */
const metricWritePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter"],
};

/** Any authenticated tenant member may read metrics. */
const metricReadPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
};

type MetricRow = typeof metricDefinitions.$inferSelect;

interface MetricOutput {
  id: string;
  name: string;
  eventName: string;
  aggregation: MetricAggregation;
  denominatorEvent: string | null;
  valuePath: string | null;
  direction: MetricDirection;
  isGuardrail: boolean;
  createdAt: Date;
}

interface AttachedExperiment {
  id: string;
  name: string;
  status: ExperimentStatus;
  isPrimary: boolean;
}

const createInputSchema = z.object({
  name: z.string().trim().min(1).max(64),
  event_name: z.string().trim().min(1).max(64),
  aggregation: z.enum(["rate", "count", "mean"]),
  denominator_event: z.string().trim().min(1).max(64).optional(),
  value_path: z.string().trim().min(1).max(128).optional(),
  direction: z.enum(["higher_better", "lower_better"]),
  is_guardrail: z.boolean().optional(),
});

/**
 * Event-mapping fields (event_name/aggregation/denominator_event/value_path)
 * are intentionally absent: changing them would silently reinterpret already
 * recorded rollups, so v1 forbids it. `.strict()` turns any attempt into a 400
 * instead of silently dropping the field.
 */
const updateInputSchema = z
  .object({
    id: z.string(),
    name: z.string().trim().min(1).max(64).optional(),
    direction: z.enum(["higher_better", "lower_better"]).optional(),
    is_guardrail: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined ||
      value.direction !== undefined ||
      value.is_guardrail !== undefined,
    { message: "at least one field must be provided" },
  );

type UpdateMetricInput = z.infer<typeof updateInputSchema>;

const idInputSchema = z.object({ id: z.string() });

const attachInputSchema = z.object({
  experiment_id: z.string(),
  metric_id: z.string(),
  is_primary: z.boolean().optional(),
});

const detachInputSchema = z.object({
  experiment_id: z.string(),
  metric_id: z.string(),
});

type AttachInput = z.infer<typeof attachInputSchema>;
type DetachInput = z.infer<typeof detachInputSchema>;

/** Drop the internal tenant key from a metric row before returning it. */
function serializeMetric(metric: MetricRow): MetricOutput {
  return {
    id: metric.id,
    name: metric.name,
    eventName: metric.eventName,
    aggregation: metric.aggregation,
    denominatorEvent: metric.denominatorEvent,
    valuePath: metric.valuePath,
    direction: metric.direction,
    isGuardrail: metric.isGuardrail,
    createdAt: metric.createdAt,
  };
}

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

/** Scope by the actor's tenant so a cross-tenant or unknown id is a 404. */
async function loadMetric(ctx: ActionContext, id: string): Promise<MetricRow> {
  const [metric] = await ctx.db
    .select()
    .from(metricDefinitions)
    .where(
      and(
        eq(metricDefinitions.id, id),
        eq(metricDefinitions.tenantId, ctx.actor.tenantId),
      ),
    )
    .limit(1);

  if (metric === undefined) {
    throw new ActionError(404, "not_found");
  }
  return metric;
}

/** Scope by the actor's tenant so a cross-tenant or unknown id is a 404. */
async function loadExperimentRef(
  ctx: ActionContext,
  id: string,
): Promise<{ id: string }> {
  const [experiment] = await ctx.db
    .select({ id: experiments.id })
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

export const createMetric = defineAction<
  z.infer<typeof createInputSchema>,
  MetricOutput
>({
  name: "metric.create",
  description:
    "Create a reusable metric definition (rate, count, or mean) in the current tenant.",
  input: createInputSchema,
  permission: metricWritePermission,
  trustDefault: "confirm",
  audit: { entity: "metric", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    try {
      const [created] = await ctx.db
        .insert(metricDefinitions)
        .values({
          id: crypto.randomUUID(),
          tenantId: ctx.actor.tenantId,
          name: input.name,
          eventName: input.event_name,
          aggregation: input.aggregation,
          // rate/count fall back to the `exposure` denominator.
          denominatorEvent: input.denominator_event ?? null,
          // mean falls back to `props.value`.
          valuePath: input.value_path ?? null,
          direction: input.direction,
          isGuardrail: input.is_guardrail ?? false,
        })
        .returning();

      if (created === undefined) {
        throw new Error("metric insert returned no row");
      }
      return serializeMetric(created);
    } catch (error) {
      // `(tenant_id, name)` is unique per tenant; any duplicate maps to 409.
      if (
        isUniqueViolation(
          error,
          "metric_definitions.tenant_id, metric_definitions.name",
        )
      ) {
        throw new ActionError(409, "metric_name_taken");
      }
      throw error;
    }
  },
});

export const listMetrics = defineAction({
  name: "metric.list",
  description:
    "List the current tenant's metric definitions with how many experiments use each.",
  input: z.object({}),
  permission: metricReadPermission,
  trustDefault: "auto",
  audit: { entity: "metric", mode: "summary" },
  handler: async (ctx) => {
    const rows = await ctx.db
      .select()
      .from(metricDefinitions)
      .where(eq(metricDefinitions.tenantId, ctx.actor.tenantId))
      .orderBy(metricDefinitions.createdAt, metricDefinitions.id);

    const attachedCount = new Map<string, number>();
    if (rows.length > 0) {
      const counts = await ctx.db
        .select({
          metricId: experimentMetrics.metricId,
          count: sql<number>`count(*)`,
        })
        .from(experimentMetrics)
        .where(
          inArray(
            experimentMetrics.metricId,
            rows.map((row) => row.id),
          ),
        )
        .groupBy(experimentMetrics.metricId);

      for (const row of counts) {
        attachedCount.set(row.metricId, row.count);
      }
    }

    return rows.map((row) => ({
      ...serializeMetric(row),
      attachedCount: attachedCount.get(row.id) ?? 0,
    }));
  },
});

export const getMetric = defineAction({
  name: "metric.get",
  description:
    "Get one metric definition and the experiments it is attached to by id.",
  input: idInputSchema,
  permission: metricReadPermission,
  trustDefault: "auto",
  audit: { entity: "metric", mode: "summary" },
  handler: async (ctx, input) => {
    const metric = await loadMetric(ctx, input.id);

    // Join through experiments so a link that somehow points at another
    // tenant's experiment is never exposed.
    const attached: AttachedExperiment[] = await ctx.db
      .select({
        id: experiments.id,
        name: experiments.name,
        status: experiments.status,
        isPrimary: experimentMetrics.isPrimary,
      })
      .from(experimentMetrics)
      .innerJoin(
        experiments,
        eq(experimentMetrics.experimentId, experiments.id),
      )
      .where(
        and(
          eq(experimentMetrics.metricId, metric.id),
          eq(experiments.tenantId, ctx.actor.tenantId),
        ),
      )
      .orderBy(experiments.createdAt, experiments.id);

    return { ...serializeMetric(metric), experiments: attached };
  },
});

export const updateMetric = defineAction<UpdateMetricInput, { ok: true }>({
  name: "metric.update",
  description:
    "Update a metric's name, direction, or guardrail flag (event mapping is immutable).",
  input: updateInputSchema,
  permission: metricWritePermission,
  trustDefault: "confirm",
  // The default detail audit records `{ input: { id, ... } }`, so the metric
  // id is captured even though the output only carries `{ ok: true }`.
  audit: { entity: "metric" },
  handler: async (ctx, input) => {
    const metric = await loadMetric(ctx, input.id);

    try {
      await ctx.db
        .update(metricDefinitions)
        .set({
          name: input.name ?? metric.name,
          direction: input.direction ?? metric.direction,
          isGuardrail: input.is_guardrail ?? metric.isGuardrail,
        })
        .where(
          and(
            eq(metricDefinitions.id, metric.id),
            eq(metricDefinitions.tenantId, ctx.actor.tenantId),
          ),
        );
    } catch (error) {
      if (
        isUniqueViolation(
          error,
          "metric_definitions.tenant_id, metric_definitions.name",
        )
      ) {
        throw new ActionError(409, "metric_name_taken");
      }
      throw error;
    }

    return { ok: true };
  },
});

export const deleteMetric = defineAction({
  name: "metric.delete",
  description:
    "Delete a metric definition that is not attached to any experiment.",
  input: idInputSchema,
  permission: metricWritePermission,
  trustDefault: "confirm",
  audit: { entity: "metric" },
  handler: async (ctx, input) => {
    // Atomic guarded delete: the metric is removed only when it belongs to the
    // actor's tenant and is referenced by no experiment link, rollup, or
    // dimensional fact. The latter two reference `metric_definitions`, so a
    // missed reference would otherwise trip the foreign key and surface as a
    // 500 instead of `metric_in_use`.
    const result = await ctx.db.runSql(sql`
      DELETE FROM metric_definitions
      WHERE id = ${input.id}
        AND tenant_id = ${ctx.actor.tenantId}
        AND NOT EXISTS (
          SELECT 1 FROM experiment_metrics WHERE metric_id = ${input.id}
        )
        AND NOT EXISTS (
          SELECT 1 FROM rollups WHERE metric_id = ${input.id}
        )
        AND NOT EXISTS (
          SELECT 1 FROM rollup_facts WHERE metric_id = ${input.id}
        )
    `);

    if (result.changes === 0) {
      // No row deleted: distinguish "no such metric in this tenant" (404) from
      // "metric still referenced" (409) with a follow-up read.
      const [metric] = await ctx.db
        .select({ id: metricDefinitions.id })
        .from(metricDefinitions)
        .where(
          and(
            eq(metricDefinitions.id, input.id),
            eq(metricDefinitions.tenantId, ctx.actor.tenantId),
          ),
        )
        .limit(1);

      if (metric === undefined) {
        throw new ActionError(404, "not_found");
      }
      throw new ActionError(409, "metric_in_use");
    }

    return { ok: true };
  },
});

export const attachMetric = defineAction<AttachInput, { ok: true }>({
  name: "metric.attach",
  description:
    "Attach a metric to an experiment, keeping exactly one primary metric per experiment.",
  input: attachInputSchema,
  permission: metricWritePermission,
  trustDefault: "confirm",
  // Detail-mode audit records `{ experiment_id, metric_id, is_primary }`.
  audit: { entity: "experiment" },
  handler: async (ctx, input) => {
    const experiment = await loadExperimentRef(ctx, input.experiment_id);
    const metric = await loadMetric(ctx, input.metric_id);

    const links = await ctx.db
      .select({
        id: experimentMetrics.id,
        metricId: experimentMetrics.metricId,
        isPrimary: experimentMetrics.isPrimary,
      })
      .from(experimentMetrics)
      .where(eq(experimentMetrics.experimentId, experiment.id));

    const existingLink = links.find((link) => link.metricId === metric.id);
    if (existingLink !== undefined) {
      // Re-attaching without a promotion request stays a conflict.
      if (input.is_primary !== true) {
        throw new ActionError(409, "already_attached");
      }
      // Already primary: idempotent success.
      if (existingLink.isPrimary) {
        return { ok: true };
      }
      // Promote the existing link with the same atomic demote+promote batch as
      // a new primary attach, so the UI never has to detach first.
      await ctx.db.unitOfWork((tx) => [
        tx
          .update(experimentMetrics)
          .set({ isPrimary: false })
          .where(
            and(
              eq(experimentMetrics.experimentId, experiment.id),
              eq(experimentMetrics.isPrimary, true),
            ),
          ),
        tx
          .update(experimentMetrics)
          .set({ isPrimary: true })
          .where(
            and(
              eq(experimentMetrics.id, existingLink.id),
              eq(experimentMetrics.experimentId, experiment.id),
            ),
          ),
      ]);
      return { ok: true };
    }

    const hasPrimary = links.some((link) => link.isPrimary);
    // The first attachment always becomes primary; this keeps "exactly one
    // primary per experiment" true from the moment a metric is linked.
    const makePrimary = input.is_primary === true || links.length === 0;

    const insertLink = ctx.db.insert(experimentMetrics).values({
      id: crypto.randomUUID(),
      experimentId: experiment.id,
      metricId: metric.id,
      isPrimary: makePrimary,
    });

    try {
      if (makePrimary && hasPrimary) {
        // Demote the old primary and promote the new one in one transaction, so
        // the partial unique index never observes two primary rows.
        await ctx.db.unitOfWork((tx) => [
          tx
            .update(experimentMetrics)
            .set({ isPrimary: false })
            .where(
              and(
                eq(experimentMetrics.experimentId, experiment.id),
                eq(experimentMetrics.isPrimary, true),
              ),
            ),
          tx.insert(experimentMetrics).values({
            id: crypto.randomUUID(),
            experimentId: experiment.id,
            metricId: metric.id,
            isPrimary: makePrimary,
          }),
        ]);
      } else {
        await insertLink;
      }
    } catch (error) {
      // A concurrent attach may slip between the check and the insert.
      if (
        isUniqueViolation(
          error,
          "experiment_metrics.experiment_id, experiment_metrics.metric_id",
        )
      ) {
        throw new ActionError(409, "already_attached");
      }
      throw error;
    }

    return { ok: true };
  },
});

export const detachMetric = defineAction<DetachInput, { ok: true }>({
  name: "metric.detach",
  description:
    "Detach a non-primary metric from an experiment (detach the primary only after promoting another).",
  input: detachInputSchema,
  permission: metricWritePermission,
  trustDefault: "confirm",
  // Detail-mode audit records `{ experiment_id, metric_id }`.
  audit: { entity: "experiment" },
  handler: async (ctx, input) => {
    const experiment = await loadExperimentRef(ctx, input.experiment_id);

    const [link] = await ctx.db
      .select({
        id: experimentMetrics.id,
        isPrimary: experimentMetrics.isPrimary,
      })
      .from(experimentMetrics)
      .where(
        and(
          eq(experimentMetrics.experimentId, experiment.id),
          eq(experimentMetrics.metricId, input.metric_id),
        ),
      )
      .limit(1);

    if (link === undefined) {
      throw new ActionError(404, "not_found");
    }
    if (link.isPrimary) {
      throw new ActionError(409, "primary_detach_blocked");
    }

    await ctx.db
      .delete(experimentMetrics)
      .where(eq(experimentMetrics.id, link.id));

    return { ok: true };
  },
});
