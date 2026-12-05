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

export const actionRoutes = new Hono<AppEnv>();

actionRoutes.post("/:name", requireAuth, tenantScope, async (c) => {
  const actor = c.get("actor");
  if (actor === undefined) return c.json({ error: "unauthorized" }, 401);

  try {
    const out = await dispatchAction(
      { db: createDb(c.env), kv: c.env.SESSIONS },
      actor,
      c.req.param("name"),
      await c.req.json(),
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
