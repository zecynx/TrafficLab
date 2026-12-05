import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import type { Env } from "../env";
import * as schema from "./schema";

export type DrizzleDb = DrizzleD1Database<typeof schema>;

export function createDb(env: Env): DrizzleDb {
  return drizzle(env.DB, { schema });
}
