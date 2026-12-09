import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { migrateDatabase, openDatabase } from "../src/db/sqlite";
import { buildDemoSeedSql } from "../src/demo/seed-sql";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function count(raw: ReturnType<typeof openDatabase>["raw"], table: string): number {
  return (raw.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
}

describe("buildDemoSeedSql", () => {
  it("generates a resettable dataset without migration rows", async () => {
    const sql = await buildDemoSeedSql();

    expect(sql.startsWith("PRAGMA defer_foreign_keys=ON;\n")).toBe(true);
    expect(sql).not.toContain("__drizzle_migrations");
    expect(sql).toContain('DELETE FROM "tenants";');
    expect(sql).toContain('INSERT INTO "tenants"');
    expect(sql).toContain('INSERT INTO "users"');
    expect(sql).toContain('INSERT INTO "rollups"');
    // 0000_init.sql creates `memberships` before its parents; the emitted SQL
    // must still insert the parents first for D1's non-transactional import.
    expect(sql.indexOf('INSERT INTO "tenants"')).toBeLessThan(
      sql.indexOf('INSERT INTO "memberships"'),
    );
    expect(sql.indexOf('INSERT INTO "users"')).toBeLessThan(
      sql.indexOf('INSERT INTO "memberships"'),
    );

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trafficlab-demo-seed-"));
    dirs.push(dir);
    const { raw, db } = openDatabase(path.join(dir, "target.db"));
    migrateDatabase(db);

    try {
      // Match D1 `/import`: every statement autocommits, so impossible FK
      // orderings and deferred-only fixes fail here instead of in CI.
      raw.pragma("foreign_keys = ON");
      expect(raw.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(raw.inTransaction).toBe(false);

      const apply = () => {
        raw.exec(sql);
        expect(raw.inTransaction).toBe(false);
      };

      apply();
      const first = {
        tenants: count(raw, "tenants"),
        users: count(raw, "users"),
        memberships: count(raw, "memberships"),
        experiments: count(raw, "experiments"),
        rollups: count(raw, "rollups"),
      };
      apply();
      const second = {
        tenants: count(raw, "tenants"),
        users: count(raw, "users"),
        memberships: count(raw, "memberships"),
        experiments: count(raw, "experiments"),
        rollups: count(raw, "rollups"),
      };

      expect(first).toEqual({
        tenants: 1,
        users: 2,
        memberships: 2,
        experiments: 3,
        rollups: 168,
      });
      expect(second).toEqual(first);
      expect(raw.pragma("foreign_key_check")).toEqual([]);
    } finally {
      raw.close();
    }
  });
});
