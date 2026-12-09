import fs from "node:fs";
import path from "node:path";
import type { SQLWrapper } from "drizzle-orm";
import BetterSqlite3 from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import {
  attachDatabaseOps,
  type Database,
  type DatabaseOperations,
  type DrizzleDb,
} from "@trafficlab/core/db/database";
import * as schema from "@trafficlab/core/db/schema";
import { resolveDefaultMigrationsDir } from "../config";

export interface OpenedDatabase {
  raw: BetterSqlite3.Database;
  db: Database;
}

/**
 * Open a Node SQLite database with the same Drizzle schema as the worker and
 * attach the platform-neutral `Database` port operations.
 */
export function openDatabase(databasePath: string): OpenedDatabase {
  if (databasePath !== ":memory:") {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  }

  const raw = new BetterSqlite3(databasePath);
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");
  raw.pragma("busy_timeout = 5000");

  const orm = drizzle(raw, { schema });

  const ops: DatabaseOperations = {
    async unitOfWork(build) {
      const statements = build(orm as unknown as DrizzleDb);
      if (statements.length === 0) return [];

      const results = raw.transaction(() =>
        statements.map((statement) =>
          (statement as unknown as { run(): { changes: number } }).run(),
        ),
      )();
      return results.map((result) => ({ changes: result.changes }));
    },
    async runSql(query: SQLWrapper) {
      return { changes: orm.run(query).changes };
    },
    async allSql<T = unknown>(query: SQLWrapper) {
      return orm.all(query) as T[];
    },
  };

  return {
    raw,
    db: attachDatabaseOps(orm as unknown as DrizzleDb, ops),
  };
}

/**
 * Apply the migrations owned by `@trafficlab/core` (packages/core/drizzle) to
 * the SQLite database. Docker passes `/app/drizzle` through `MIGRATIONS_DIR`.
 */
export function migrateDatabase(
  db: Database,
  migrationsDir: string = resolveDefaultMigrationsDir(),
): void {
  migrate(db as unknown as BetterSQLite3Database<typeof schema>, {
    migrationsFolder: migrationsDir,
  });
}
