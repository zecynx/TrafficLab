import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { memberships, tenants, users } from "../src/db/schema";
import { openTestDb } from "./support/sqlite";

describe("Database port (better-sqlite3)", () => {
  it("applies every migration and exposes the 23 business tables", async () => {
    const { db, close } = openTestDb();
    try {
      const rows = await db.allSql<{ name: string }>(
        sql`SELECT name FROM sqlite_master
            WHERE type = 'table'
              AND name NOT LIKE 'sqlite_%'
              AND name NOT LIKE '__drizzle%'
            ORDER BY name`,
      );
      const names = rows.map((row) => row.name);
      expect(names).toHaveLength(23);
      expect(names).toContain("tenants");
      expect(names).toContain("qj_rounds");
      expect(names).toContain("dimension_sets");
      expect(names).toContain("rollup_facts");
    } finally {
      close();
    }
  });

  it("runs a multi-statement unit of work and reports changes", async () => {
    const { db, close } = openTestDb();
    try {
      const tenantId = crypto.randomUUID();
      const userId = crypto.randomUUID();

      const results = await db.unitOfWork((tx) => [
        tx.insert(tenants).values({ id: tenantId, name: "Acme" }),
        tx.insert(users).values({
          id: userId,
          email: "uow@example.com",
          name: "UoW",
          passwordHash: "hash",
        }),
        tx.insert(memberships).values({
          id: crypto.randomUUID(),
          userId,
          tenantId,
          role: "viewer",
        }),
      ]);

      expect(results).toEqual([{ changes: 1 }, { changes: 1 }, { changes: 1 }]);
    } finally {
      close();
    }
  });

  it("runs a raw update and reads the new value back", async () => {
    const { db, close } = openTestDb();
    try {
      const userId = crypto.randomUUID();
      await db.insert(users).values({
        id: userId,
        email: "raw@example.com",
        name: "Before",
        passwordHash: "hash",
      });

      const result = await db.runSql(
        sql`UPDATE users SET name = ${"After"} WHERE id = ${userId}`,
      );
      expect(result).toEqual({ changes: 1 });

      const rows = await db.allSql<{ name: string }>(
        sql`SELECT name FROM users WHERE id = ${userId}`,
      );
      expect(rows).toEqual([{ name: "After" }]);
    } finally {
      close();
    }
  });

  it("returns an empty result for an empty unit of work", async () => {
    const { db, close } = openTestDb();
    try {
      await expect(db.unitOfWork(() => [])).resolves.toEqual([]);
    } finally {
      close();
    }
  });
});
