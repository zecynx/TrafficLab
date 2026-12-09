import { createMiddleware } from "hono/factory";
import { coreConfigFromEnv } from "../adapters/core-config";
import { createDb } from "../db/client";
import { isDemoGuarded } from "../demo/gate";
import type { AppEnv } from "./auth";

export { DEMO_GUARDED_ACTIONS } from "../demo/gate";

/**
 * Demo-instance vandalism guard, modelled on the QueryJudge precedent. The
 * demo accounts are fully interactive for the experiment workflow, but
 * destructive commands are denied so one visitor cannot gut the instance for
 * everyone before the daily reseed. UX mirrors it by hiding the buttons; this
 * middleware is the enforcement.
 *
 * Must run after requireAuth (it needs the authenticated actor) and on the
 * command layer so it can read the targeted action name (`/api/actions/:name`).
 * The predicate itself lives in `isDemoGuarded` so the MCP transport enforces
 * the exact same rule.
 */
export const demoGuard = createMiddleware<AppEnv>(async (c, next) => {
  const action = c.req.param("name");
  const actor = c.get("actor");

  if (
    action !== undefined &&
    actor !== undefined &&
    (await isDemoGuarded(
      coreConfigFromEnv(c.env),
      createDb(c.env),
      actor,
      action,
    ))
  ) {
    return c.json({ error: "demo_guarded" }, 403);
  }

  await next();
});
