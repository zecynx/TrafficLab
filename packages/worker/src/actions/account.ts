import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { hashPassword, verifyPassword } from "../auth/crypto";
import { users } from "../db/schema";
import {
  ActionError,
  defineAction,
  type Permission,
} from "./types";

/** Every signed-in member may change their own password, never via a token. */
const accountPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
  sessionOnly: true,
};

export const changePassword = defineAction<
  { current_password: string; new_password: string },
  { ok: true }
>({
  name: "account.changePassword",
  description: "Change the signed-in user's own password.",
  input: z.object({
    current_password: z.string().min(1),
    new_password: z.string().min(8),
  }),
  permission: accountPermission,
  trustDefault: "confirm",
  audit: {
    entity: "user",
    entityId: (_out, actor) => actor.userId,
    mode: "summary",
  },
  handler: async (ctx, input) => {
    const userId = ctx.actor.userId;
    if (userId === null) {
      throw new ActionError(401, "unauthorized");
    }

    const [user] = await ctx.db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (
      user === undefined ||
      !(await verifyPassword(user.passwordHash, input.current_password))
    ) {
      throw new ActionError(400, "invalid_current_password");
    }

    const passwordHash = await hashPassword(input.new_password);
    // Bumping the version revokes this and every other live session for the
    // user; API tokens ignore the version, so they keep working.
    await ctx.db
      .update(users)
      .set({
        passwordHash,
        sessionVersion: sql`${users.sessionVersion} + 1`,
      })
      .where(eq(users.id, userId));

    return { ok: true };
  },
});
