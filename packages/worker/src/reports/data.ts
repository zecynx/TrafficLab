import { eq, sql } from "drizzle-orm";
import type { DrizzleDb } from "../db/client";
import { rollups, type MetricAggregation } from "../db/schema";

export interface VariantMetricSum {
  numerator: number;
  denominator: number;
  sumSquares: number;
}

/** variantKey → metricId → accumulated numerator/denominator/sumSquares. */
export type VariantSums = Map<string, Map<string, VariantMetricSum>>;

/**
 * Read pre-aggregated rollups for an experiment, summing every source (ingest
 * plus each backfill batch) and every day. Ingest and backfill rows share the
 * same rollup key apart from `source`, so grouping by variant/metric is what
 * keeps the report from dropping or double-counting either track.
 */
export async function loadVariantSums(
  db: DrizzleDb,
  experimentId: string,
): Promise<VariantSums> {
  const rows = await db
    .select({
      variantKey: rollups.variantKey,
      metricId: rollups.metricId,
      numerator: sql<number>`sum(${rollups.numerator})`,
      denominator: sql<number>`sum(${rollups.denominator})`,
      sumSquares: sql<number>`sum(${rollups.sumSquares})`,
    })
    .from(rollups)
    .where(eq(rollups.experimentId, experimentId))
    .groupBy(rollups.variantKey, rollups.metricId);

  const sums: VariantSums = new Map();
  for (const row of rows) {
    let metrics = sums.get(row.variantKey);
    if (metrics === undefined) {
      metrics = new Map();
      sums.set(row.variantKey, metrics);
    }
    metrics.set(row.metricId, {
      numerator: Number(row.numerator ?? 0),
      denominator: Number(row.denominator ?? 0),
      sumSquares: Number(row.sumSquares ?? 0),
    });
  }
  return sums;
}

/**
 * Collapse one metric's accumulated numerator/denominator into its report
 * value. All three aggregation modes divide: rate is event/denominator-event,
 * count is event/exposure (the v1 per-unit approximation), and mean is
 * sum-of-values/value-row-count. A zero denominator means "no data" → null.
 */
export function metricValue(
  aggregation: MetricAggregation,
  numerator: number,
  denominator: number,
): number | null {
  if (denominator === 0) return null;

  switch (aggregation) {
    case "rate":
    case "count":
    case "mean":
      return numerator / denominator;
  }
}
