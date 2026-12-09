/**
 * Additive dimensional fact writer.
 *
 * Facts mirror `rollups` but add a dimension-set key. Ingest accumulates
 * counters additively; backfill overwrites the slice exactly. Statements are
 * chunked to stay under D1's 100 bound-parameter limit (13 columns × 7 = 91).
 */

import { sql } from "drizzle-orm";
import type { Database } from "../db/database";
import { rollupFacts } from "../db/schema";

export interface RollupFactContribution {
  experimentId: string;
  variantKey: string;
  metricId: string;
  day: string;
  source: string;
  dimensionSetId: string;
  numerator: number;
  denominator: number;
  sumSquares: number;
  eventCount: number;
  exposureCount: number;
  triggeredCount: number;
}

export const ROLLUP_FACTS_PER_STATEMENT = 7;

/**
 * Upsert fact contributions. `add` accumulates every counter; `overwrite`
 * replaces them with the inbound row (backfill semantics). The unique target is
 * the full slice key.
 */
export async function writeRollupFacts(
  db: Database,
  rows: RollupFactContribution[],
  mode: "add" | "overwrite",
): Promise<void> {
  for (
    let offset = 0;
    offset < rows.length;
    offset += ROLLUP_FACTS_PER_STATEMENT
  ) {
    const chunk = rows.slice(offset, offset + ROLLUP_FACTS_PER_STATEMENT);
    await db
      .insert(rollupFacts)
      .values(chunk.map((row) => ({ id: crypto.randomUUID(), ...row })))
      .onConflictDoUpdate({
        target: [
          rollupFacts.experimentId,
          rollupFacts.variantKey,
          rollupFacts.metricId,
          rollupFacts.day,
          rollupFacts.source,
          rollupFacts.dimensionSetId,
        ],
        set:
          mode === "add"
            ? {
                numerator: sql`${rollupFacts.numerator} + excluded.numerator`,
                denominator: sql`${rollupFacts.denominator} + excluded.denominator`,
                sumSquares: sql`${rollupFacts.sumSquares} + excluded.sum_squares`,
                eventCount: sql`${rollupFacts.eventCount} + excluded.event_count`,
                exposureCount: sql`${rollupFacts.exposureCount} + excluded.exposure_count`,
                triggeredCount: sql`${rollupFacts.triggeredCount} + excluded.triggered_count`,
              }
            : {
                numerator: sql`excluded.numerator`,
                denominator: sql`excluded.denominator`,
                sumSquares: sql`excluded.sum_squares`,
                eventCount: sql`excluded.event_count`,
                exposureCount: sql`excluded.exposure_count`,
                triggeredCount: sql`excluded.triggered_count`,
              },
      });
  }
}
