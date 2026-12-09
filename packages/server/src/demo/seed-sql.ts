import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDemoPasswordHasher } from "@trafficlab/core/auth/demo-password";
import { seedDemo } from "@trafficlab/core/demo/seed";
import { migrateDatabase, openDatabase } from "../db/sqlite";

/** Quote an SQL identifier with the standard doubled-quote escape. */
function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Serialize a better-sqlite3 column value as a SQLite literal. */
function serializeValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";

  switch (typeof value) {
    case "number":
      if (!Number.isFinite(value)) {
        throw new Error(`Cannot serialize non-finite number: ${value}`);
      }
      return String(value);
    case "bigint":
      return value.toString();
    case "string":
      // SQLite string literals use doubled single quotes.
      return `'${value.replace(/'/g, "''")}'`;
    default:
      if (value instanceof Uint8Array) {
        return `X'${Buffer.from(value).toString("hex")}'`;
      }
      throw new Error(`Cannot serialize value of type ${typeof value}`);
  }
}

/**
 * Build a complete, repeatable demo reset script: every application table is
 * emptied (reverse creation order) and refilled from a freshly seeded database
 * (creation order). Foreign keys are deferred so DELETEs and INSERTs can run in
 * one transaction regardless of declaration order.
 *
 * The temporary database is seeded with the same hasher a demo deployment
 * uses, so the emitted password hash authenticates against demo logins.
 */
export async function buildDemoSeedSql(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trafficlab-demo-seed-"));
  const databasePath = path.join(dir, "demo.db");
  const { raw, db } = openDatabase(databasePath);

  try {
    migrateDatabase(db);
    await seedDemo(db, createDemoPasswordHasher());

    const tables = raw
      .prepare(
        `SELECT name FROM sqlite_master
           WHERE type = 'table'
             AND name NOT LIKE 'sqlite_%'
             AND name != '__drizzle_migrations'
           ORDER BY rowid`,
      )
      .all()
      .map((row) => (row as { name: string }).name);

    const statements: string[] = ["PRAGMA defer_foreign_keys=ON;"];

    for (const table of [...tables].reverse()) {
      statements.push(`DELETE FROM ${quoteIdentifier(table)};`);
    }

    for (const table of tables) {
      const statement = raw.prepare(
        `SELECT * FROM ${quoteIdentifier(table)} LIMIT 0`,
      );
      const columns = statement.columns().map((column) => column.name);
      if (columns.length === 0) continue;

      const rows = raw
        .prepare(`SELECT * FROM ${quoteIdentifier(table)}`)
        .all() as Array<Record<string, unknown>>;

      for (const row of rows) {
        const values = columns.map((column) => serializeValue(row[column]));
        statements.push(
          `INSERT INTO ${quoteIdentifier(table)} (${columns
            .map(quoteIdentifier)
            .join(", ")}) VALUES (${values.join(", ")});`,
        );
      }
    }

    return `${statements.join("\n")}\n`;
  } finally {
    raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
