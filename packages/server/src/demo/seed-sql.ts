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
 * Order application tables parent-before-child using their declared foreign
 * keys. Ties keep the creation order from `sqlite_master`, so the output is
 * deterministic. D1's `/import` endpoint (used by `wrangler d1 execute --file`)
 * is not a transaction, which makes creation-order inserts unsafe: a child
 * table created before its parent must still be inserted after it.
 */
function orderTablesByForeignKeys(
  raw: ReturnType<typeof openDatabase>["raw"],
  tables: readonly string[],
): string[] {
  const known = new Set(tables);
  const parents = new Map<string, Set<string>>();

  for (const table of tables) {
    const rows = raw
      .prepare(`SELECT "table" AS parent FROM pragma_foreign_key_list(?)`)
      .all(table) as Array<{ parent: string }>;
    const tableParents = new Set<string>();
    for (const row of rows) {
      if (known.has(row.parent)) tableParents.add(row.parent);
    }
    parents.set(table, tableParents);
  }

  const remaining = new Set(tables);
  const ordered: string[] = [];

  while (remaining.size > 0) {
    // `tables` is in creation order, so the first ready table wins ties.
    const ready = tables.find((table) => {
      if (!remaining.has(table)) return false;
      return [...(parents.get(table) ?? [])].every(
        (parent) => !remaining.has(parent),
      );
    });
    if (ready === undefined) {
      const cycle = [...remaining].join(", ");
      throw new Error(
        `Cannot order demo seed tables: foreign-key cycle among ${cycle}`,
      );
    }
    ordered.push(ready);
    remaining.delete(ready);
  }

  return ordered;
}

/**
 * Build a complete, repeatable demo reset script: every application table is
 * emptied (reverse dependency order) and refilled from a freshly seeded
 * database (dependency order). `PRAGMA defer_foreign_keys=ON` is kept for
 * transactional local paths, but D1's `/import` endpoint is not a transaction,
 * so the emitted statement order must be foreign-key safe on its own.
 *
 * The temporary database is seeded with the same hasher a demo deployment
 * uses, so the emitted password hash authenticates against demo logins.
 */
export async function buildDemoSeedSql(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trafficlab-demo-seed-"));

  try {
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
      const orderedTables = orderTablesByForeignKeys(raw, tables);

      const statements: string[] = ["PRAGMA defer_foreign_keys=ON;"];

      for (const table of [...orderedTables].reverse()) {
        statements.push(`DELETE FROM ${quoteIdentifier(table)};`);
      }

      for (const table of orderedTables) {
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
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
