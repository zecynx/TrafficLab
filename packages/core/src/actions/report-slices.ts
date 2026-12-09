import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { experiments } from "../db/schema";
import { ACTIVE_DIMENSIONS } from "../dimensions";
import { ReportTargetNotFoundError } from "../reports/compute";
import { computeSlices, type SliceReport } from "../reports/slices";
import { reportReadPermission } from "./report";
import { ActionError, defineAction } from "./types";

const reportSlicesInputSchema = z.object({
  experiment_id: z.string().min(1),
  dimension: z.enum(ACTIVE_DIMENSIONS),
  metric_ids: z.array(z.string().min(1)).max(20).optional(),
  day_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  day_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  include_unknown: z.boolean().default(true),
  limit: z.number().int().min(1).max(100).default(50),
});

/**
 * Per-dimension slice measurement for one experiment.
 *
 * Unlike `report.get`, a no-metric experiment is not an error here: the
 * handler deliberately skips the `no_metrics` guard. With facts present the
 * report still returns values, each marked `insufficient_data` with
 * `no_primary_metric`; with no facts it returns an empty value list.
 * Cross-tenant ids stay indistinguishable from unknown ones (404).
 */
export const reportSlices = defineAction<
  z.input<typeof reportSlicesInputSchema>,
  SliceReport
>({
  name: "report.slices",
  description:
    "Compute per-dimension slice metrics for one experiment: per-value variant comparisons, per-slice SRM, and dimension data quality.",
  input: reportSlicesInputSchema,
  permission: reportReadPermission,
  trustDefault: "auto",
  audit: { entity: "report", mode: "summary" },
  handler: async (ctx, input) => {
    const [experiment] = await ctx.db
      .select({ id: experiments.id })
      .from(experiments)
      .where(
        and(
          eq(experiments.id, input.experiment_id),
          eq(experiments.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);
    if (experiment === undefined) {
      throw new ActionError(404, "not_found");
    }

    try {
      return await computeSlices(ctx.db, experiment.id, input.dimension, {
        metricIds: input.metric_ids,
        dayStart: input.day_start,
        dayEnd: input.day_end,
        includeUnknown: input.include_unknown,
        limit: input.limit,
      });
    } catch (error) {
      // The experiment can be deleted between the guard above and the compute;
      // surface that race as the same 404 rather than an opaque 500.
      if (error instanceof ReportTargetNotFoundError) {
        throw new ActionError(404, "not_found");
      }
      throw error;
    }
  },
});
