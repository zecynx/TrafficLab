import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../runtime/context";

/**
 * QueryJudge-style tenant middleware: requireAuth already authenticated the
 * request; this exposes the actor's tenant to downstream handlers so queries
 * can be scoped without re-deriving it from the session.
 */
export const tenantScope = createMiddleware<AppEnv>(async (c, next) => {
  const actor = c.get("actor");
  if (actor === undefined) {
    return c.json({ error: "unauthorized" }, 401);
  }

  c.set("tenantId", actor.tenantId);
  await next();
});
