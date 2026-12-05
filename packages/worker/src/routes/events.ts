import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ActionError, dispatchAction } from "../actions";
import { createDb } from "../db/client";
import { requireAuth, type AppEnv } from "../middleware/auth";
import { tenantScope } from "../middleware/tenant";

/** `instanceof` can fail across duplicate bundles; fall back to the name. */
function isActionError(err: unknown): err is ActionError {
  return (
    err instanceof ActionError ||
    (err as { name?: string } | null)?.name === "ActionError"
  );
}

/**
 * `POST /api/events` — thin alias for `POST /api/actions/event.ingest`.
 *
 * Same authentication, input, output, row-level tolerance, and audit policy:
 * it simply dispatches the registered action, so the two endpoints stay
 * semantically equivalent by construction.
 */
export const eventRoutes = new Hono<AppEnv>();

eventRoutes.post("/", requireAuth, tenantScope, async (c) => {
  const actor = c.get("actor");
  if (actor === undefined) return c.json({ error: "unauthorized" }, 401);

  let rawInput: unknown;
  try {
    rawInput = await c.req.json();
  } catch {
    // A malformed or empty body is a client error, not a server fault.
    return c.json({ error: "invalid_params" }, 400);
  }

  try {
    const out = await dispatchAction(
      {
        db: createDb(c.env),
        kv: c.env.SESSIONS,
        eventsQueue: c.env.EVENTS_QUEUE,
      },
      actor,
      "event.ingest",
      rawInput,
    );
    return c.json(out);
  } catch (e) {
    if (isActionError(e)) {
      return c.json(
        { error: e.code, ...(e.issues !== undefined ? { issues: e.issues } : {}) },
        e.status as ContentfulStatusCode,
      );
    }
    throw e;
  }
});
