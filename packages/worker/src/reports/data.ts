import { eq, sql } from "drizzle-orm";
import type { DrizzleDb } from "../db/client";
import { rollups, type MetricAggregation } from "../db/schema";

export interface VariantMetricSum {
  numerator: number;
  denominator: number;
  sumSquares: number;
  /**
   * Rows that predate the M4 `sum_squares` accumulator: `sum_squares = 0`
   * while `numerator <> 0` is impossible for a post-M4 mean row (a non-zero
   * numerator implies at least one non-zero value, hence Σx² > 0). Consulted
   * only for `mean` metrics; any such row makes that arm untestable rather than
   * understating its variance from mixed legacy/new data.
   */
  legacyRows: number;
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
      legacyRows: sql<number>`sum(
        CASE
          WHEN ${rollups.sumSquares} = 0 AND ${rollups.numerator} <> 0 THEN 1
          ELSE 0
        END
      )`,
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
      legacyRows: Number(row.legacyRows ?? 0),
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
