import type { Env } from "../env";

/**
 * Demo accounts are identified by email (not id) because Task 5's seed owns
 * their row ids. The guard looks the email up from the authenticated user, so
 * a demo account can never dodge it by rotating a session or API token.
 */
export const DEMO_ADMIN_EMAIL = "demo-admin@trafficlab.dev";
export const DEMO_EXPERIMENTER_EMAIL = "demo-experimenter@trafficlab.dev";

/** Both loginable demo accounts are guarded alike. */
export const DEMO_ACCOUNT_EMAILS: ReadonlySet<string> = new Set([
  DEMO_ADMIN_EMAIL,
  DEMO_EXPERIMENTER_EMAIL,
]);

/**
 * Demo features exist only when the deployment opts in via the wrangler
 * `[env.demo]` environment. Any other value (unset, "false", "1", …) keeps
 * every demo feature inert so self-hosted deployments are unaffected.
 */
export function isDemoMode(env: Pick<Env, "DEMO_MODE">): boolean {
  return env.DEMO_MODE === "true";
}
