import type { SQLWrapper } from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import {
  attachDatabaseOps,
  type Database,
  type DatabaseOperations,
  type DrizzleDb as CoreDrizzleDb,
} from "@trafficlab/core/db/database";
import type { Env } from "../env";
import * as schema from "./schema";

export type DrizzleDb = DrizzleD1Database<typeof schema>;

/**
 * D1 keeps its native query surface (including `batch`) while also exposing the
 * platform-neutral `Database` operations. Task 7 narrows this to `Database`
 * once every call site consumes the port.
 */
export type WorkerDatabase = Database & DrizzleDb;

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
