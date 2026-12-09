import type { SQLWrapper } from "drizzle-orm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import {
  attachDatabaseOps,
  type Database,
  type DatabaseOperations,
  type DrizzleDb,
} from "../../src/db/database";
import * as schema from "../../src/db/schema";

const MIGRATIONS_FOLDER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../drizzle",
);

/**
 * Open an in-memory SQLite database with the shared Drizzle schema and every
 * migration applied. Mirrors the platform `Database` port used by both the
 * Cloudflare and Node adapters.
 */
export function openTestDb(): {
  raw: BetterSqlite3.Database;
  db: Database;
  close: () => void;
} {
  const raw = new BetterSqlite3(":memory:");
  raw.pragma("foreign_keys = ON");

  const orm = drizzle(raw, { schema });
  migrate(orm, { migrationsFolder: MIGRATIONS_FOLDER });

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
    async runSql(query) {
      return { changes: orm.run(query).changes };
    },
    async allSql<T = unknown>(query: SQLWrapper) {
      return orm.all(query) as T[];
    },
  };

  return {
    raw,
    db: attachDatabaseOps(orm as unknown as DrizzleDb, ops),
    close: () => raw.close(),
  };
}
