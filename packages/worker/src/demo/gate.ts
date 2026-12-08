import { eq } from "drizzle-orm";
import type { Actor } from "../actions/types";
import { createDb, type DrizzleDb } from "../db/client";
import { users } from "../db/schema";
import type { Env } from "../env";

/**
 * Demo accounts are identified by email (not id) because Task 5's seed owns
 * their row ids. The guard looks the email up from the authenticated user, so
 * a demo account can never dodge it by rotating a session or API token.
 */
export const DEMO_ADMIN_EMAIL = "demo-admin@trafficlab.dev";
export const DEMO_EXPERIMENTER_EMAIL = "demo-experimenter@trafficlab.dev";

/**
 * Daily reseed cadence (03:17 UTC, matching QueryJudge's demo schedule).
 * Shared by the scheduled dispatcher and `GET /demo/status` so the advertised
 * cron and the registered trigger can never drift; keep it in sync with
 * `[env.demo.triggers]` in wrangler.toml.
 */
export const DEMO_RESET_CRON = "17 3 * * *";

/** Both loginable demo accounts are guarded alike. */
export const DEMO_ACCOUNT_EMAILS: ReadonlySet<string> = new Set([
  DEMO_ADMIN_EMAIL,
  DEMO_EXPERIMENTER_EMAIL,
]);

/**
 * Destructive actions a demo visitor must not be able to perform: deleting
 * configuration, minting/revoking credentials, changing membership, flipping
 * the trust policy, configuring outbound requests (webhooks, sister-link
 * endpoints/tokens, QJ CSVs) and downloading the tenant archive. The
 * experiment lifecycle (start / pause / resume / conclude) is intentionally
 * absent — the demo walkthrough must reach a conclusion before the daily
 * reseed, and it never needs to configure outbound destinations.
 */
export const DEMO_GUARDED_ACTIONS: ReadonlySet<string> = new Set([
  "experiment.delete",
  "layer.delete",
  "link.delete",
  "metric.delete",
  "token.create",
  "token.revoke",
  "member.disable",
  "member.invite",
  "member.resetPassword",
  "member.update",
  "account.changePassword",
  "trust.set",
  "event.setWebhook",
  "link.create",
  "link.update",
  "link.test",
  "experiment.qj.configure",
  "tenant.export",
]);

/**
 * Demo features exist only when the deployment opts in via the wrangler
 * `[env.demo]` environment. Any other value (unset, "false", "1", …) keeps
 * every demo feature inert so self-hosted deployments are unaffected.
 */
export function isDemoMode(env: Pick<Env, "DEMO_MODE">): boolean {
  return env.DEMO_MODE === "true";
}

async function isDemoAccount(
  db: DrizzleDb,
  userId: string,
): Promise<boolean> {
  const [user] = await db
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  return user !== undefined && DEMO_ACCOUNT_EMAILS.has(user.email);
}

/**
 * The single demo-vandalism predicate shared by every command surface: the
 * REST command middleware and the hosted MCP transport both resolve the action
 * name first and then call this. Keeping the check in one place means a new
 * surface cannot silently bypass the guard.
 *
 * Cheap checks (demo mode, guarded name, system actor) run before the demo
 * account lookup, so reads and lifecycle commands add no queries.
 */
export async function isDemoGuarded(
  env: Env,
  actor: Pick<Actor, "userId">,
  actionName: string,
): Promise<boolean> {
  if (!isDemoMode(env)) return false;
  if (!DEMO_GUARDED_ACTIONS.has(actionName)) return false;
  if (actor.userId === null) return false;

  return await isDemoAccount(createDb(env), actor.userId);
}
