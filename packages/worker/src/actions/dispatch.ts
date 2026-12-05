import { writeAuditLog } from "../audit/log";
import type { DrizzleDb } from "../db/client";
import { getAction } from "./registry";
import { ActionError, type ActionContext, type Actor } from "./types";

const SENSITIVE_KEY = /password|token|secret/i;

/**
 * Deep-redact values whose key looks like a credential. Matching values are
 * replaced with the literal "[redacted]"; everything else is traversed so
 * nested secrets are covered too.
 */
function redact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redact);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : redact(val);
    }
    return out;
  }
  return value;
}

/**
 * Execute a domain action through the command layer.
 *
 * Fixed order: getAction → zod safeParse → permission → handler → audit →
 * return output. Handler errors are re-thrown untouched (the route layer
 * sanitizes them). A successful dispatch awaits the audit write so it is
 * never lost to the Workers runtime terminating an un-awaited promise.
 */
export async function dispatchAction(
  base: { db: DrizzleDb; kv: KVNamespace; eventsQueue: Queue },
  actor: Actor,
  name: string,
  rawInput: unknown,
): Promise<unknown> {
  const def = getAction(name);
  if (!def) {
    throw new ActionError(404, "unknown_action");
  }

  const parsed = def.input.safeParse(rawInput);
  if (!parsed.success) {
    throw new ActionError(400, "invalid_params", parsed.error.issues);
  }

  if (def.permission.kind === "role") {
    if (actor.role === null) {
      throw new ActionError(401, "unauthorized");
    }
    if (!def.permission.roles.includes(actor.role)) {
      throw new ActionError(403, "forbidden");
    }
    if (def.permission.sessionOnly && actor.authMethod === "token") {
      throw new ActionError(403, "session_required");
    }
  }

  const ctx: ActionContext = {
    db: base.db,
    kv: base.kv,
    eventsQueue: base.eventsQueue,
    actor,
  };
  const output = await def.handler(ctx, parsed.data);

  const mode = def.audit.mode ?? "detail";
  const detail = mode === "summary" ? null : { input: redact(rawInput) };

  try {
    await writeAuditLog(base.db, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      action: name,
      entity: def.audit.entity,
      entityId: def.audit.entityId ? def.audit.entityId(output) : null,
      detail,
    });
  } catch (error) {
    // The audit write is awaited so it survives the Workers runtime, but a
    // failure must never fail (or propagate out of) the dispatch itself.
    console.error("Failed to write audit log", error);
  }

  return output;
}
