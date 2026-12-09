import { and, eq } from "drizzle-orm";
import type { Database } from "../db/database";
import { trustPolicies } from "../db/schema";

export type Trust = "auto" | "confirm";

/** The slice of an action definition trust resolution needs. */
export interface TrustAction {
  name: string;
  trustDefault: Trust;
}

/**
 * Effective trust for one tenant/action pair: a tenant override row wins,
 * otherwise the action's built-in default applies. No policy engine.
 */
export async function resolveTrust(
  db: Database,
  tenantId: string,
  action: TrustAction,
): Promise<Trust> {
  const [row] = await db
    .select({ mode: trustPolicies.mode })
    .from(trustPolicies)
    .where(
      and(
        eq(trustPolicies.tenantId, tenantId),
        eq(trustPolicies.action, action.name),
      ),
    )
    .limit(1);

  return row?.mode ?? action.trustDefault;
}
