import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  configVersions,
  experiments,
  layers,
  reportSnapshots,
  rollups,
  type ExperimentStatus,
} from "../db/schema";
import { defineAction, type Permission } from "./types";

/** Any authenticated tenant member may read the operational overview. */
const opsReadPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
};

/** Every experiment state is present in `by_status`, even at zero. */
const EXPERIMENT_STATUSES = [
  "draft",
  "running",
  "paused",
  "concluded",
  "archived",
] as const satisfies readonly ExperimentStatus[];

type ConclusionDecisionType = "rollout" | "rollback" | "extend";

export interface RecentConclusion {
  experiment_id: string;
  name: string;
  /** ISO-8601 timestamp of the config version that recorded the conclusion. */
  concluded_at: string;
  decision: {
    type: ConclusionDecisionType;
    variant_key?: string;
    reason: string;
  };
}

export interface OpsSummary {
  experiments: {
    total: number;
    by_status: Record<ExperimentStatus, number>;
  };
  layers: { total: number };
  events_today: { accepted: number };
  alerts: { active: number };
  recent_conclusions: RecentConclusion[];
}

/** The decision payload written by `experiment.conclude` into its snapshot. */
const conclusionDecisionSchema = z.object({
  type: z.enum(["rollout", "rollback", "extend"]),
  variant_key: z.string().optional(),
  reason: z.string(),
});

/**
 * Every config version stores `{ experiment, variants }`; only the
 * `experiment.status` / `experiment.decision` slice is needed to locate the
 * conclusion marker. Unknown snapshots (legacy or hand-seeded) are tolerated.
 */
const configSnapshotSchema = z.object({
  experiment: z
    .object({
      status: z.string().optional(),
      decision: z.unknown().optional(),
    })
    .optional(),
});

/** Project the stored payload onto the pinned output shape, dropping extras. */
function parseDecision(
  value: unknown,
): RecentConclusion["decision"] | null {
  const parsed = conclusionDecisionSchema.safeParse(value);
  if (!parsed.success) return null;
  return {
    type: parsed.data.type,
    ...(parsed.data.variant_key !== undefined
      ? { variant_key: parsed.data.variant_key }
      : {}),
    reason: parsed.data.reason,
  };
}

const opsSummaryInputSchema = z.object({});

/**
 * Tenant-level operational overview, read-only across the whole tenant.
 *
 * `concluded_at` is not a column on experiments: the conclusion is recorded as
 * a config version whose snapshot carries `status: "concluded"`, so that
 * version's `createdAt` is the authoritative conclusion time. The decision
 * payload is read from that snapshot, falling back to the experiment's current
 * `decision` column for rows that predate the snapshot convention.
 */
export const opsSummary = defineAction<
  z.infer<typeof opsSummaryInputSchema>,
  OpsSummary
>({
  name: "ops.summary",
  description:
    "Tenant operational overview: experiment and layer counts, today's approximate event volume, active alerts, and recent conclusions.",
  input: opsSummaryInputSchema,
  permission: opsReadPermission,
  trustDefault: "auto",
  audit: { entity: "ops", mode: "summary" },
  handler: async (ctx) => {
    const tenantId = ctx.actor.tenantId;
    const today = new Date().toISOString().slice(0, 10);
    // Conclusion candidates: archived experiments retain their decision, so
    // they count as recent conclusions alongside currently concluded ones.
    const concludedFilter = and(
      eq(experiments.tenantId, tenantId),
      inArray(experiments.status, ["concluded", "archived"]),
      isNotNull(experiments.decision),
    );

    const [
      statusRows,
      layerRows,
      eventRows,
      snapshotRows,
      conclusionCandidates,
      conclusionVersionRows,
    ] = await Promise.all([
      ctx.db
        .select({
          status: experiments.status,
          total: sql<number>`count(*)`,
        })
        .from(experiments)
        .where(eq(experiments.tenantId, tenantId))
        .groupBy(experiments.status),
      ctx.db
        .select({ total: sql<number>`count(*)` })
        .from(layers)
        .where(eq(layers.tenantId, tenantId)),
      // Approximate accepted-event volume: rollups are pre-aggregated per
      // metric/variant/day/source, so summing numerator + denominator counts
      // every accumulated counter rather than unique raw events. This cheap
      // exposure-shaped gauge is the pinned definition for the overview.
      ctx.db
        .select({
          accepted: sql<number>`coalesce(sum(${rollups.numerator} + ${rollups.denominator}), 0)`,
        })
        .from(rollups)
        .innerJoin(experiments, eq(rollups.experimentId, experiments.id))
        .where(
          and(eq(experiments.tenantId, tenantId), eq(rollups.day, today)),
        ),
      // One snapshot per experiment is the invariant today; newest-first
      // ordering keeps the "latest snapshot" semantics if that ever changes.
      ctx.db
        .select({
          experimentId: reportSnapshots.experimentId,
          alerts: reportSnapshots.alerts,
          computedAt: reportSnapshots.computedAt,
        })
        .from(reportSnapshots)
        .innerJoin(experiments, eq(reportSnapshots.experimentId, experiments.id))
        .where(eq(experiments.tenantId, tenantId))
        .orderBy(desc(reportSnapshots.computedAt)),
      ctx.db
        .select({
          id: experiments.id,
          name: experiments.name,
          decision: experiments.decision,
          createdAt: experiments.createdAt,
        })
        .from(experiments)
        .where(concludedFilter),
      // Joined (rather than an id list) so a large tenant never hits a bind
      // parameter limit. The snapshot carries the conclusion marker + decision.
      ctx.db
        .select({
          experimentId: configVersions.experimentId,
          version: configVersions.version,
          snapshot: configVersions.snapshot,
          createdAt: configVersions.createdAt,
        })
        .from(configVersions)
        .innerJoin(experiments, eq(configVersions.experimentId, experiments.id))
        .where(concludedFilter),
    ]);

    const byStatus = Object.fromEntries(
      EXPERIMENT_STATUSES.map((status) => [status, 0]),
    ) as Record<ExperimentStatus, number>;
    let totalExperiments = 0;
    for (const row of statusRows) {
      const count = Number(row.total);
      byStatus[row.status] = count;
      totalExperiments += count;
    }

    const seenSnapshots = new Set<string>();
    let activeAlerts = 0;
    for (const snapshot of snapshotRows) {
      if (seenSnapshots.has(snapshot.experimentId)) continue;
      seenSnapshots.add(snapshot.experimentId);
      if (Array.isArray(snapshot.alerts) && snapshot.alerts.length > 0) {
        activeAlerts += 1;
      }
    }

    const conclusionMarkers = new Map<
      string,
      { version: number; at: Date; decision: unknown }
    >();
    const latestVersions = new Map<string, { version: number; at: Date }>();
    for (const row of conclusionVersionRows) {
      const latest = latestVersions.get(row.experimentId);
      if (latest === undefined || row.version > latest.version) {
        latestVersions.set(row.experimentId, {
          version: row.version,
          at: row.createdAt,
        });
      }

      const parsed = configSnapshotSchema.safeParse(row.snapshot);
      if (!parsed.success || parsed.data.experiment?.status !== "concluded") {
        continue;
      }
      // Exactly one version can enter `concluded` (the state machine never
      // returns to it); the lowest matching version is the transition.
      const marker = conclusionMarkers.get(row.experimentId);
      if (marker === undefined || row.version < marker.version) {
        conclusionMarkers.set(row.experimentId, {
          version: row.version,
          at: row.createdAt,
          decision: parsed.data.experiment.decision,
        });
      }
    }

    const conclusions: RecentConclusion[] = [];
    for (const experiment of conclusionCandidates) {
      const marker = conclusionMarkers.get(experiment.id);
      const decision =
        parseDecision(marker?.decision) ??
        parseDecision(experiment.decision);
      if (decision === null) continue;

      const concludedAt =
        marker?.at ??
        latestVersions.get(experiment.id)?.at ??
        experiment.createdAt;
      conclusions.push({
        experiment_id: experiment.id,
        name: experiment.name,
        concluded_at: concludedAt.toISOString(),
        decision,
      });
    }

    conclusions.sort(
      (left, right) =>
        right.concluded_at.localeCompare(left.concluded_at) ||
        left.experiment_id.localeCompare(right.experiment_id),
    );

    return {
      experiments: { total: totalExperiments, by_status: byStatus },
      layers: { total: Number(layerRows[0]?.total ?? 0) },
      events_today: { accepted: Number(eventRows[0]?.accepted ?? 0) },
      alerts: { active: activeAlerts },
      recent_conclusions: conclusions.slice(0, 10),
    };
  },
});
