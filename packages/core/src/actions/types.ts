import type { SQLWrapper } from "drizzle-orm";
import type { ZodType } from "zod";
import type { Database, DatabaseBatch } from "../db/database";
import type { MembershipRole } from "../db/schema";
import type {
  CoreConfig,
  EventIngestMessage,
  JobQueue,
  PasswordHasher,
  SessionStore,
} from "../ports";

/** Who is performing the action. */
export type ActorType = "user" | "token" | "system";

export interface Actor {
  type: ActorType;
  /** null for system actors. */
  userId: string | null;
  /** Empty string is allowed for public actions. */
  tenantId: string;
  role: MembershipRole | null;
  authMethod: "session" | "token" | "system";
}

export type Permission =
  | { kind: "public" }
  | { kind: "role"; roles: MembershipRole[]; sessionOnly?: boolean };

export interface ActionContext {
  db: Database;
  sessions: SessionStore;
  /** Producer for the `event-ingest` queue (event.ingest only, for now). */
  eventsQueue: JobQueue<EventIngestMessage>;
  passwords: PasswordHasher;
  config: CoreConfig;
  actor: Actor;
}

/** D1-shaped raw statement result (`batch`/`run` return it today). */
export interface RawStatementResult {
  meta: { changes: number };
}

/**
 * Temporary raw-statement view of the database port still used by action
 * handlers (`batch`/`run`/`all`). Task 5 folds these calls into `Database`
 * ports; until then handlers narrow the port structurally here so the
 * D1-shaped `{ meta: { changes } }` results keep their types.
 */
export interface RawActionDatabase extends Database {
  batch(statements: readonly DatabaseBatch[]): Promise<RawStatementResult[]>;
  run(query: SQLWrapper): Promise<RawStatementResult>;
  all<T = unknown>(query: SQLWrapper): Promise<T[]>;
}

/** Narrow a `Database` port to the temporary raw statement surface. */
export function rawActionDb(db: Database): RawActionDatabase {
  return db as unknown as RawActionDatabase;
}

export interface ActionDef<I = unknown, O = unknown> {
  /** Unique name, e.g. "token.create". */
  name: string;
  /** English description; surfaced as the M2 MCP tool description. */
  description: string;
  input: ZodType<I>;
  permission: Permission;
  /** M4+ system-agent trust policy. */
  trustDefault: "auto" | "confirm";
  audit: {
    entity: string;
    /** Entity id derived from the output, or from the actor for self actions. */
    entityId?: (out: O, actor: Actor) => string | null;
    /**
     * `detail` (default) records the redacted input; `summary` records no
     * input at all (detail written as null).
     */
    mode?: "detail" | "summary";
  };
  handler: (ctx: ActionContext, input: I) => Promise<O>;
}

/**
 * Domain error surfaced to the route layer, which turns it into the unified
 * `{ error: "<snake_code>" }` envelope (validation failures carry `issues`).
 */
export class ActionError extends Error {
  constructor(
    public status: number,
    public code: string,
    public issues?: unknown,
  ) {
    super(code);
    this.name = "ActionError";
  }
}

/** Identity helper that pins the generic parameters of an action definition. */
export function defineAction<I, O>(def: ActionDef<I, O>): ActionDef<I, O> {
  return def;
}
