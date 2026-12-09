import type { ZodType } from "zod";
import type { Database } from "../db/database";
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
