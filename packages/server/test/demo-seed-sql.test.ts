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

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trafficlab-demo-seed-"));
    dirs.push(dir);
    const { raw, db } = openDatabase(path.join(dir, "target.db"));
    migrateDatabase(db);

    try {
      const apply = () => raw.exec(`BEGIN;\n${sql}\nCOMMIT;`);
      apply();
      const first = {
        tenants: count(raw, "tenants"),
        users: count(raw, "users"),
        rollups: count(raw, "rollups"),
      };
      apply();
      const second = {
        tenants: count(raw, "tenants"),
        users: count(raw, "users"),
        rollups: count(raw, "rollups"),
      };

      expect(first).toEqual({ tenants: 1, users: 2, rollups: 168 });
      expect(second).toEqual(first);
      expect(raw.pragma("foreign_key_check")).toEqual([]);
    } finally {
      raw.close();
    }
  });
});
