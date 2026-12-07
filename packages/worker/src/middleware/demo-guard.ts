import { eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import { createDb } from "../db/client";
import { users } from "../db/schema";
import { DEMO_ACCOUNT_EMAILS, isDemoMode } from "../demo/gate";
import type { AppEnv } from "./auth";

/**
 * Destructive actions a demo visitor must not be able to perform: deleting
 * configuration, minting/revoking credentials, changing membership, and
 * flipping the trust policy. The experiment lifecycle (start / pause / resume
 * / conclude) is intentionally absent — the demo walkthrough must reach a
 * conclusion before the daily reseed.
 */
export const DEMO_GUARDED_ACTIONS: ReadonlySet<string> = new Set([
  "experiment.delete",
  "layer.delete",
  "link.delete",
  "token.create",
  "token.revoke",
  "member.disable",
  "member.invite",
  "trust.set",
]);

/**
 * Demo-instance vandalism guard, modelled on the QueryJudge precedent. The
 * demo accounts are fully interactive for the experiment workflow, but
 * destructive commands are denied so one visitor cannot gut the instance for
 * everyone before the daily reseed. UX mirrors it by hiding the buttons; this
 * middleware is the enforcement.
 *
 * Inert unless DEMO_MODE=true. Must run after requireAuth (it needs the
 * authenticated actor) and on the command layer so it can read the targeted
 * action name (`/api/actions/:name`). Only guarded action names trigger the
 * demo-account lookup, so reads and lifecycle commands stay cheap.
 */
export const demoGuard = createMiddleware<AppEnv>(async (c, next) => {
  if (!isDemoMode(c.env)) return await next();

  const action = c.req.param("name");
  if (action === undefined || !DEMO_GUARDED_ACTIONS.has(action)) {
    return await next();
  }

  const actor = c.get("actor");
  if (actor === undefined || actor.userId === null) return await next();

  const [user] = await createDb(c.env)
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, actor.userId))
    .limit(1);

  if (user !== undefined && DEMO_ACCOUNT_EMAILS.has(user.email)) {
    return c.json({ error: "demo_guarded" }, 403);
  }

  await next();
});
