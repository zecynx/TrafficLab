import { createMiddleware } from "hono/factory";
import { isDemoGuarded } from "../demo/gate";
import type { AppEnv } from "../runtime/context";
import { services } from "../runtime/services";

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

  if (action !== undefined && actor !== undefined) {
    const { config, db } = services(c);
    if (await isDemoGuarded(config, db, actor, action)) {
      return c.json({ error: "demo_guarded" }, 403);
    }
  }

  await next();
});
