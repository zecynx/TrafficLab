import type { SQLWrapper } from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import {
  attachDatabaseOps,
  type DatabaseOperations,
  type DrizzleDb as CoreDrizzleDb,
} from "@trafficlab/core/db/database";
import type { Env } from "../env";
import * as schema from "./schema";

/**
 * D1's native query surface (including `batch`/`run`/`all`) plus the
 * platform-neutral `Database` operations. Keeping the intersection at the
 * operations level (rather than `& Database`, whose `batch`/`run` overloads
 * would shadow D1's) preserves D1 result types while still satisfying the
 * `Database` port structurally. Task 7 narrows call sites to `Database`.
 */
export type DrizzleDb = DrizzleD1Database<typeof schema> & DatabaseOperations;

export type WorkerDatabase = DrizzleDb;

export function createDb(env: Env): WorkerDatabase {
  const db = drizzle(env.DB, { schema });
  const ops: DatabaseOperations = {
    async unitOfWork(build) {
      const statements = build(db as unknown as CoreDrizzleDb);
      if (statements.length === 0) return [];
      const results = (await db.batch(statements as never)) as {
        meta: { changes?: number };
      }[];
      return results.map((r) => ({ changes: r.meta.changes ?? 0 }));
    },
    async runSql(query: SQLWrapper) {
      return { changes: (await db.run(query)).meta.changes ?? 0 };
    },
    async allSql<T = unknown>(query: SQLWrapper) {
      return (await db.all(query)) as T[];
    },
  };
  return attachDatabaseOps(db as unknown as CoreDrizzleDb, ops) as WorkerDatabase;
}
