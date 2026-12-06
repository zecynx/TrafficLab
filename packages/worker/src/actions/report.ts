import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  experimentMetrics,
  experiments,
  trustPolicies,
  type TrustMode,
} from "../db/schema";
import {
  computeReport,
  loadReportLinks,
  refreshReportSnapshot,
  ReportNoMetricsError,
  ReportTargetNotFoundError,
  type ReportLinkSections,
  type ReportPayload,
} from "../reports/compute";
import {
  ActionError,
  defineAction,
  type Permission,
} from "./types";
import { listActions } from "./registry";

/**
 * Pinned trust defaults. Tenant rows override individual actions; everything
 * else falls back to this map.
 */
export const DEFAULT_TRUST_POLICIES = {
  "report.refresh": "auto",
  "assignment.assign": "auto",
  "experiment.conclude": "confirm",
  "experiment.start": "confirm",
  "experiment.pause": "confirm",
  "experiment.resume": "confirm",
  "experiment.archive": "confirm",
} as const satisfies Record<string, TrustMode>;

/** Merge a tenant's overrides over the pinned defaults. */
export function mergeTrustPolicies(
  overrides: Array<{ action: string; mode: TrustMode }>,
): Record<string, TrustMode> {
  const policies: Record<string, TrustMode> = { ...DEFAULT_TRUST_POLICIES };
  for (const override of overrides) {
    policies[override.action] = override.mode;
  }
  return policies;
}

/** Manual refreshes are writer actions; reads are open to every member. */
const reportRefreshPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter"],
};

const trustReadPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
};

/** A live report is readable by every authenticated tenant member. */
const reportReadPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
};

const trustWritePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin"],
};

const reportRefreshInputSchema = z.object({
  experiment_id: z.string().optional(),
});

const reportGetInputSchema = z.object({
  experiment_id: z.string().min(1),
});

const trustGetInputSchema = z.object({});

const trustSetInputSchema = z.object({
  action: z.string().trim().min(1),
  mode: z.enum(["auto", "confirm"]),
});

/**
 * Recompute one experiment's report and persist its snapshot. With no id,
 * refresh every running experiment in the caller's tenant; paused experiments
 * are intentionally left alone (their snapshot reflects the last running
 * state until the next manual refresh). A failing experiment in the sweep is
 * logged and counted rather than aborting the rest of the batch, mirroring the
 * cron's per-experiment isolation.
 */
export const reportRefresh = defineAction<
  z.infer<typeof reportRefreshInputSchema>,
  { refreshed: number; failed: number }
>({
  name: "report.refresh",
  description:
    "Recompute report snapshots for one experiment or every running experiment in the tenant.",
  input: reportRefreshInputSchema,
  permission: reportRefreshPermission,
  trustDefault: "auto",
  audit: { entity: "report" },
  handler: async (ctx, input) => {
    const tenantId = ctx.actor.tenantId;

    if (input.experiment_id !== undefined) {
      const [experiment] = await ctx.db
        .select({ id: experiments.id })
        .from(experiments)
        .where(
          and(
            eq(experiments.id, input.experiment_id),
            eq(experiments.tenantId, tenantId),
          ),
        )
        .limit(1);
      if (experiment === undefined) {
        throw new ActionError(404, "not_found");
      }

      // An explicit single-experiment refresh mirrors report.get: an experiment
      // with nothing to report on is rejected rather than snapshotted empty.
      try {
        await refreshReportSnapshot(ctx.db, experiment.id);
      } catch (error) {
        if (error instanceof ReportNoMetricsError) {
          throw new ActionError(400, "no_metrics");
        }
        if (error instanceof ReportTargetNotFoundError) {
          throw new ActionError(404, "not_found");
        }
        throw error;
      }
      return { refreshed: 1, failed: 0 };
    }

    const running = await ctx.db
      .select({ id: experiments.id })
      .from(experiments)
      .where(
        and(
          eq(experiments.tenantId, tenantId),
          eq(experiments.status, "running"),
        ),
      )
      .orderBy(experiments.createdAt, experiments.id);

    let refreshed = 0;
    let failed = 0;
    for (const experiment of running) {
      try {
        await refreshReportSnapshot(ctx.db, experiment.id);
        refreshed += 1;
      } catch (error) {
        failed += 1;
        console.error("report.refresh: snapshot failed", {
          experimentId: experiment.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { refreshed, failed };
  },
});

/**
 * Compute an experiment's full report live (never from a snapshot) so the
 * answer always reflects the latest rollups. The experiment is resolved inside
 * the caller's tenant first, so a cross-tenant id is indistinguishable from an
 * unknown one (404). An experiment with no attached metrics has nothing to
 * report on and is rejected as `400 no_metrics`.
 *
 * The sister-link blocks (`qj`/`sb`) are assembled from live link tracking
 * rather than the stats payload, so snapshots keep their stats-only semantics.
 */
export const reportGet = defineAction<
  z.infer<typeof reportGetInputSchema>,
  ReportPayload & ReportLinkSections
>({
  name: "report.get",
  description:
    "Compute and return an experiment's full live report: variant metrics, significance, SRM, guardrails, alerts, suggested conclusion, and sister-link blocks.",
  input: reportGetInputSchema,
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

    const [attached] = await ctx.db
      .select({ id: experimentMetrics.id })
      .from(experimentMetrics)
      .where(eq(experimentMetrics.experimentId, experiment.id))
      .limit(1);
    if (attached === undefined) {
      throw new ActionError(400, "no_metrics");
    }

    try {
      const [report, links] = await Promise.all([
        computeReport(ctx.db, experiment.id),
        loadReportLinks(ctx.db, experiment.id),
      ]);
      return { ...report, ...links };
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

/** Any authenticated member sees the effective policy map. */
export const trustGet = defineAction<
  z.infer<typeof trustGetInputSchema>,
  { policies: Record<string, TrustMode> }
>({
  name: "trust.get",
  description: "Get the tenant's effective trust policy map.",
  input: trustGetInputSchema,
  permission: trustReadPermission,
  trustDefault: "auto",
  audit: { entity: "trust", mode: "summary" },
  handler: async (ctx) => {
    const overrides = await ctx.db
      .select({ action: trustPolicies.action, mode: trustPolicies.mode })
      .from(trustPolicies)
      .where(eq(trustPolicies.tenantId, ctx.actor.tenantId));

    return { policies: mergeTrustPolicies(overrides) };
  },
});

/** Only tenant admins may change a trust policy. */
export const trustSet = defineAction<
  z.infer<typeof trustSetInputSchema>,
  { ok: true }
>({
  name: "trust.set",
  description: "Override one action's trust mode for the tenant.",
  input: trustSetInputSchema,
  permission: trustWritePermission,
  // A token must not lift the gate it is subject to: changing trust policy is
  // itself a human decision. Cookie sessions are unaffected by the gate; a
  // tenant that genuinely wants token-managed trust can first set
  // `trust.set` to auto from a cookie session.
  trustDefault: "confirm",
  audit: { entity: "trust" },
  handler: async (ctx, input) => {
    const tenantId = ctx.actor.tenantId;

    // Trust overrides may only target a real command-layer action. The action
    // registry is the authoritative allow-list (defaults are a subset of it),
    // so an unknown name is a client error instead of an inert row.
    const registered = new Set(listActions().map((action) => action.name));
    if (!registered.has(input.action)) {
      throw new ActionError(400, "invalid_params");
    }

    await ctx.db
      .insert(trustPolicies)
      .values({ tenantId, action: input.action, mode: input.mode })
      .onConflictDoUpdate({
        target: [trustPolicies.tenantId, trustPolicies.action],
        set: { mode: input.mode },
      });

    return { ok: true };
  },
});
