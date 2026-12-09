import type { SQLWrapper } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type * as schema from "./schema";

export type DrizzleDb = BaseSQLiteDatabase<"sync" | "async", unknown, typeof schema>;
export type QueryDb = Omit<DrizzleDb, "run" | "all">;
export type DatabaseBatch = BatchItem<"sqlite">;

export interface UnitOfWorkResult {
  changes: number;
}
export interface DatabaseOperations {
  unitOfWork(build: (tx: DrizzleDb) => readonly DatabaseBatch[]): Promise<UnitOfWorkResult[]>;
  runSql(query: SQLWrapper): Promise<{ changes: number }>;
  allSql<T = unknown>(query: SQLWrapper): Promise<T[]>;
}
export type Database = QueryDb & DatabaseOperations;

export function attachDatabaseOps(db: DrizzleDb, ops: DatabaseOperations): Database {
  return Object.assign(db, ops) as Database;
}
