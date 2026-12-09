import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { dimensionSets, rollupFacts } from "../src/db/schema";
import {
  ALL_DIMENSION_SET_ID,
  canonicalDimensionJson,
  dimensionSetId,
  ensureAllDimensionSet,
  ensureDimensionSets,
  ROLLUP_FACTS_PER_STATEMENT,
  writeRollupFacts,
} from "../src/dimensions";
import { openTestDb } from "./support/sqlite";
import { seedDimensionFixture } from "./support/dimension-fixture";

const values = { device: "mobile", market: "us", category_l1: "digital", intent_type: "target_finding" };

describe("dimension set identity", () => {
  it("is stable under key order and differs when a value differs", async () => {
    const reordered = { intent_type: "target_finding", category_l1: "digital", market: "us", device: "mobile" };
    expect(canonicalDimensionJson(values)).toBe(canonicalDimensionJson(reordered));
    await expect(dimensionSetId(values)).resolves.toBe(await dimensionSetId(reordered));
    await expect(dimensionSetId(values)).resolves.not.toBe(await dimensionSetId({ ...values, market: "cn" }));
    expect(ROLLUP_FACTS_PER_STATEMENT).toBe(7); // D1: 13 columns × 7 = 91 bound parameters
  });
});

describe("dimension set persistence and facts", () => {
  it("dedupes sets, ensures __all__, and writes additive/overwrite facts", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedDimensionFixture(db);
      // Twice: the reserved set insert must be idempotent.
      await ensureAllDimensionSet(db);
      await ensureAllDimensionSet(db);
      await ensureDimensionSets(db, [values, values]);
      const rows = await db.select().from(dimensionSets);
      expect(rows.filter((row) => row.id === ALL_DIMENSION_SET_ID)).toHaveLength(1);
      expect(rows.filter((row) => row.id !== ALL_DIMENSION_SET_ID)).toHaveLength(1);

      const set = rows.find((row) => row.id !== ALL_DIMENSION_SET_ID)!;
      const fact = {
        experimentId: fixture.experimentId,
        variantKey: fixture.controlKey,
        metricId: fixture.metricId,
        day: "2026-12-08",
        source: "ingest",
        dimensionSetId: set.id,
        numerator: 1,
        denominator: 2,
        sumSquares: 3,
        eventCount: 4,
        exposureCount: 5,
        triggeredCount: 6,
      };

      await writeRollupFacts(db, [fact], "add");
      await writeRollupFacts(db, [fact], "add");
      let facts = await db.select().from(rollupFacts).where(
        and(eq(rollupFacts.experimentId, fixture.experimentId), eq(rollupFacts.dimensionSetId, set.id)),
      );
      expect(facts).toHaveLength(1);
      expect(facts[0]).toMatchObject({
        numerator: 2,
        denominator: 4,
        sumSquares: 6,
        eventCount: 8,
        exposureCount: 10,
        triggeredCount: 12,
      });

      await writeRollupFacts(
        db,
        [
          {
            ...fact,
            numerator: 5,
            denominator: 6,
            sumSquares: 7,
            eventCount: 8,
            exposureCount: 9,
            triggeredCount: 10,
          },
        ],
        "overwrite",
      );
      facts = await db.select().from(rollupFacts).where(
        and(eq(rollupFacts.experimentId, fixture.experimentId), eq(rollupFacts.dimensionSetId, set.id)),
      );
      expect(facts[0]).toMatchObject({
        numerator: 5,
        denominator: 6,
        sumSquares: 7,
        eventCount: 8,
        exposureCount: 9,
        triggeredCount: 10,
      });
    } finally {
      close();
    }
  });

  it("writes more than one statement's worth of facts in a single call", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedDimensionFixture(db);
      await ensureDimensionSets(db, [values]);
      const set = (await db.select().from(dimensionSets))[0]!;
      const facts = Array.from({ length: 8 }, (_, index) => ({
        experimentId: fixture.experimentId,
        variantKey: fixture.treatmentKey,
        metricId: fixture.metricId,
        day: `2026-12-${String(index + 1).padStart(2, "0")}`,
        source: "ingest",
        dimensionSetId: set.id,
        numerator: 1,
        denominator: 1,
        sumSquares: 0,
        eventCount: 1,
        exposureCount: 1,
        triggeredCount: 0,
      }));

      await writeRollupFacts(db, facts, "add");

      const stored = await db.select().from(rollupFacts).where(
        eq(rollupFacts.experimentId, fixture.experimentId),
      );
      expect(stored).toHaveLength(8);
    } finally {
      close();
    }
  });
});
