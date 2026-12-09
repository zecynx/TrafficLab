import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { dimensionSets, rollupFacts } from "../src/db/schema";
import { openTestDb } from "./support/sqlite";

describe("dimension tables", () => {
  it("applies the migration and has the additive tables", async () => {
    const { db, close } = openTestDb();
    try {
      const names = (
        await db.allSql<{ name: string }>(
          sql`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('dimension_sets','rollup_facts') ORDER BY name`,
        )
      ).map((row) => row.name);
      expect(names).toEqual(["dimension_sets", "rollup_facts"]);
    } finally {
      close();
    }
  });

  it("dedupes a dimension set by id", async () => {
    const { db, close } = openTestDb();
    try {
      await db.insert(dimensionSets).values({
        id: "ds-1",
        dimensionsJson: "{}",
        device: "mobile",
        market: "us",
        categoryL1: "digital",
        intentType: "target_finding",
      });
      await expect(
        db.insert(dimensionSets).values({
          id: "ds-1",
          dimensionsJson: "{}",
          device: "mobile",
          market: "us",
          categoryL1: "digital",
          intentType: "target_finding",
        }),
      ).rejects.toThrow();
    } finally {
      close();
    }
  });
});
