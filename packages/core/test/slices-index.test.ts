import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { openTestDb } from "./support/sqlite";

describe("slice query indexes", () => {
  it("has the composite fact index and the dimension lookup indexes", async () => {
    const { db, close } = openTestDb();
    try {
      const names = (
        await db.allSql<{ name: string }>(
          sql`SELECT name FROM sqlite_master WHERE type='index' AND name IN ('rollup_facts_experiment_dimension_idx','dimension_sets_device_idx','dimension_sets_market_idx','dimension_sets_category_l1_idx','dimension_sets_intent_type_idx') ORDER BY name`,
        )
      ).map((row) => row.name);
      expect(names).toEqual([
        "dimension_sets_category_l1_idx",
        "dimension_sets_device_idx",
        "dimension_sets_intent_type_idx",
        "dimension_sets_market_idx",
        "rollup_facts_experiment_dimension_idx",
      ]);
    } finally {
      close();
    }
  });
});
