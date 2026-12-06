import { eq } from "drizzle-orm";
import { DEFAULT_TRUST_POLICIES } from "../actions/report";
import { createDb } from "../db/client";
import {
  experiments,
  trustPolicies,
  type TrustMode,
} from "../db/schema";
import type { Env } from "../env";
import { refreshReportSnapshot, ReportNoMetricsError } from "../reports/compute";

export interface ReportRefreshStats {
  refreshed: number;
  skipped: number;
}

/**
 * Half-hourly cron: recompute snapshots for every running experiment.
 *
 * Trust is evaluated per owning tenant: a tenant that overrides
 * `report.refresh` to `confirm` is skipped wholesale (the system agent may not
 * act without confirmation) and the skip is logged. One failing experiment
 * must not abort the rest of the sweep.
 */
export async function handleScheduledReportRefresh(
  env: Env,
): Promise<ReportRefreshStats> {
  const db = createDb(env);

  const [running, overrides] = await Promise.all([
    db
      .select({ id: experiments.id, tenantId: experiments.tenantId })
      .from(experiments)
      .where(eq(experiments.status, "running"))
      .orderBy(experiments.createdAt, experiments.id),
    db
      .select({ tenantId: trustPolicies.tenantId, mode: trustPolicies.mode })
      .from(trustPolicies)
      .where(eq(trustPolicies.action, "report.refresh")),
  ]);

  const modeByTenant = new Map<string, TrustMode>();
  for (const override of overrides) {
    modeByTenant.set(override.tenantId, override.mode);
  }

  const stats: ReportRefreshStats = { refreshed: 0, skipped: 0 };

  for (const experiment of running) {
    const mode =
      modeByTenant.get(experiment.tenantId) ??
      DEFAULT_TRUST_POLICIES["report.refresh"];

    if (mode === "confirm") {
      stats.skipped += 1;
      console.log("report-refresh: skipped experiment on confirm policy", {
        experimentId: experiment.id,
        tenantId: experiment.tenantId,
      });
      continue;
    }

    try {
      await refreshReportSnapshot(db, experiment.id);
      stats.refreshed += 1;
    } catch (error) {
      if (error instanceof ReportNoMetricsError) {
        // Nothing to report on yet; do not persist an empty snapshot.
        stats.skipped += 1;
        console.log("report-refresh: skipped experiment with no metrics", {
          experimentId: experiment.id,
        });
        continue;
      }
      // A single malformed experiment must not stop the sweep.
      console.error("report-refresh: snapshot failed", {
        experimentId: experiment.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  console.log("report-refresh: completed", stats);
  return stats;
}
