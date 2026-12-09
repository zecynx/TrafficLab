import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { z } from "zod";
import { generateToken } from "../auth/tokens";
import {
  memberships,
  users,
  type MembershipRole,
} from "../db/schema";
import {
  ActionError,
  defineAction,
  rawActionDb,
  type ActionContext,
  type Permission,
} from "./types";

/** A prepared statement that can be composed into an atomic D1 batch. */
type BatchStatement = BatchItem<"sqlite">;

/** Member management is reserved for tenant admins. */
const memberManagementPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin"],
};

/** Collect messages from an error and its nested causes (D1 wraps errors). */
function errorMessages(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      messages.push(current.message);
      current = (current as { cause?: unknown }).cause;
    } else if (typeof current === "object") {
      const record = current as { message?: unknown; cause?: unknown };
      if (typeof record.message === "string") messages.push(record.message);
      current = record.cause;
    } else {
      messages.push(String(current));
      break;
    }
  }
  return messages.join(" | ");
}

/** True when the error (or a nested cause) is a D1 UNIQUE violation for a
 * `table.column` target (matched literally, not as a regular expression). */
function isUniqueViolation(error: unknown, target: string): boolean {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`UNIQUE constraint failed:\\s*${escaped}`, "i").test(
    errorMessages(error),
  );
}

export const inviteMember = defineAction<
  { email: string; name: string; role: "experimenter" | "viewer" },
  {
    id: string;
    email: string;
    name: string;
    role: "experimenter" | "viewer";
    initialPassword: string;
  }
>({
  name: "member.invite",
  description: "Invite a member to the current tenant.",
  input: z.object({
    email: z.email(),
    name: z.string().trim().min(1),
    role: z.enum(["experimenter", "viewer"]),
  }),
  permission: memberManagementPermission,
  trustDefault: "confirm",
  audit: { entity: "user", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const id = crypto.randomUUID();
    // The initial password is returned exactly once, here; only its Argon2id
    // hash is stored. `status` falls back to its `"active"` default.
    const initialPassword = generateToken().slice(0, 12);
    const passwordHash = await ctx.passwords.hash(initialPassword);

    try {
      await rawActionDb(ctx.db).batch([
        ctx.db.insert(users).values({
          id,
          email: input.email,
          name: input.name,
          passwordHash,
        }),
        ctx.db.insert(memberships).values({
          id: crypto.randomUUID(),
          userId: id,
          tenantId: ctx.actor.tenantId,
          role: input.role,
        }),
      ]);
    } catch (error) {
      // `users.email` is globally unique, so any existing email (this or
      // another tenant) maps to email_taken.
      if (isUniqueViolation(error, "users.email")) {
        throw new ActionError(409, "email_taken");
      }
      throw error;
    }

    return {
      id,
      email: input.email,
      name: input.name,
      role: input.role,
      initialPassword,
    };
  },
});

export const listMembers = defineAction({
  name: "member.list",
  description: "List the current tenant's members.",
  input: z.object({}),
  permission: memberManagementPermission,
  trustDefault: "auto",
  audit: { entity: "user", mode: "summary" },
  handler: async (ctx) => {
    return ctx.db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: memberships.role,
        status: users.status,
        createdAt: users.createdAt,
      })
      .from(memberships)
      .innerJoin(users, eq(memberships.userId, users.id))
      .where(eq(memberships.tenantId, ctx.actor.tenantId))
      .orderBy(memberships.createdAt);
  },
});

const memberColumns = {
  id: users.id,
  email: users.email,
  name: users.name,
  role: memberships.role,
  status: users.status,
  createdAt: users.createdAt,
};

/** Read one tenant-scoped member row, or undefined when absent. */
async function findMember(
  db: ActionContext["db"],
  tenantId: string,
  userId: string,
): Promise<
  | {
      id: string;
      email: string;
      name: string;
      role: MembershipRole;
      status: "active" | "disabled";
      createdAt: Date;
    }
  | undefined
> {
  const [member] = await db
    .select(memberColumns)
    .from(memberships)
    .innerJoin(users, eq(memberships.userId, users.id))
    .where(
      and(
        eq(memberships.userId, userId),
        eq(memberships.tenantId, tenantId),
      ),
    )
    .limit(1);
  return member;
}

/**
 * SQL predicate that refuses a write which would leave the tenant without an
 * active `tenant_admin`. It is embedded in every guarded UPDATE so the check
 * and the write are one statement: two admins disabling each other
 * concurrently serialize on D1 and exactly one succeeds.
 *
 * True when the target is not an active tenant admin, or when another active
 * tenant admin exists.
 */
function lastAdminGuard(tenantId: string, targetUserId: string) {
  return sql`(
    NOT EXISTS (
      SELECT 1
      FROM memberships AS target_membership
      JOIN users AS target_user ON target_user.id = target_membership.user_id
      WHERE target_membership.tenant_id = ${tenantId}
        AND target_membership.user_id = ${targetUserId}
        AND target_membership.role = 'tenant_admin'
        AND target_user.status = 'active'
    )
    OR EXISTS (
      SELECT 1
      FROM memberships AS other_membership
      JOIN users AS other_user ON other_user.id = other_membership.user_id
      WHERE other_membership.tenant_id = ${tenantId}
        AND other_membership.role = 'tenant_admin'
        AND other_membership.user_id <> ${targetUserId}
        AND other_user.status = 'active'
    )
  )`;
}

export const updateMember = defineAction<
  {
    id: string;
    name?: string;
    role?: MembershipRole;
    status?: "active" | "disabled";
  },
  {
    id: string;
    email: string;
    name: string;
    role: MembershipRole;
    status: "active" | "disabled";
    createdAt: Date;
  }
>({
  name: "member.update",
  description: "Update a member's name, role or status.",
  input: z.object({
    id: z.string(),
    name: z.string().trim().min(1).optional(),
    role: z.enum(["tenant_admin", "experimenter", "viewer"]).optional(),
    status: z.enum(["active", "disabled"]).optional(),
  }),
  permission: memberManagementPermission,
  trustDefault: "confirm",
  audit: { entity: "user", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const member = await findMember(ctx.db, ctx.actor.tenantId, input.id);
    if (member === undefined) {
      throw new ActionError(404, "not_found");
    }

    // Disabling yourself is always rejected, regardless of how many admins the
    // tenant has: the guard never depends on the caller's own status.
    if (input.id === ctx.actor.userId && input.status === "disabled") {
      throw new ActionError(400, "cannot_disable_self");
    }

    const adminGuard = lastAdminGuard(ctx.actor.tenantId, input.id);

    // Role and status live in different tables, so a request that changes both
    // needs two guarded statements in one D1 batch. The status guard runs
    // after a role demotion and therefore passes once the target is no longer
    // an admin; if the role guard refuses, the status guard refuses too
    // because the target is still the sole active admin. The two statements
    // therefore commit together or change nothing. The name write stays
    // outside this batch because it is never part of the last-admin guard.
    const guarded: BatchStatement[] = [];

    if (input.role !== undefined && input.role !== member.role) {
      guarded.push(
        ctx.db
          .update(memberships)
          .set({ role: input.role })
          .where(
            and(
              eq(memberships.userId, input.id),
              eq(memberships.tenantId, ctx.actor.tenantId),
              adminGuard,
            ),
          ),
      );
    }

    if (input.status !== undefined && input.status !== member.status) {
      guarded.push(
        ctx.db
          .update(users)
          .set(
            input.status === "disabled"
              ? {
                  status: input.status,
                  // Disabling revokes live sessions; re-enabling must not
                  // reset the counter (that would revive them).
                  sessionVersion: sql`${users.sessionVersion} + 1`,
                }
              : { status: input.status },
          )
          .where(and(eq(users.id, input.id), adminGuard)),
      );
    }

    if (guarded.length > 0) {
      const results = await rawActionDb(ctx.db).batch(
        guarded as unknown as [BatchStatement, ...BatchStatement[]],
      );
      if (results.some((result) => result.meta.changes === 0)) {
        throw new ActionError(409, "last_admin");
      }
    }

    // The name lives on `users` and is never part of the last-admin guard, so
    // it is written only after the guarded batch committed.
    if (input.name !== undefined && input.name !== member.name) {
      await ctx.db
        .update(users)
        .set({ name: input.name })
        .where(eq(users.id, input.id));
    }

    const updated = await findMember(ctx.db, ctx.actor.tenantId, input.id);
    if (updated === undefined) {
      throw new ActionError(404, "not_found");
    }
    return updated;
  },
});

export const resetMemberPassword = defineAction({
  name: "member.resetPassword",
  description: "Reset a member's password and return the new initial password.",
  input: z.object({ id: z.string() }),
  permission: memberManagementPermission,
  trustDefault: "confirm",
  audit: { entity: "user" },
  handler: async (ctx, input) => {
    // Scope by the actor's tenant so a cross-tenant or unknown id is
    // indistinguishable and maps uniformly to 404.
    const [membership] = await ctx.db
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(
        and(
          eq(memberships.userId, input.id),
          eq(memberships.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (membership === undefined) {
      throw new ActionError(404, "not_found");
    }

    const initialPassword = generateToken().slice(0, 12);
    const passwordHash = await ctx.passwords.hash(initialPassword);
    await ctx.db
      .update(users)
      .set({
        passwordHash,
        sessionVersion: sql`${users.sessionVersion} + 1`,
      })
      .where(eq(users.id, input.id));

    return { initialPassword };
  },
});

export const disableMember = defineAction({
  name: "member.disable",
  description: "Disable a member of the current tenant.",
  input: z.object({ id: z.string() }),
  permission: memberManagementPermission,
  trustDefault: "confirm",
  audit: { entity: "user" },
  handler: async (ctx, input) => {
    // Scope by the actor's tenant so a cross-tenant or unknown id is
    // indistinguishable and maps uniformly to 404.
    const [membership] = await ctx.db
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(
        and(
          eq(memberships.userId, input.id),
          eq(memberships.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (membership === undefined) {
      throw new ActionError(404, "not_found");
    }

    // A tenant_admin must never disable their own account: with no other admin
    // the tenant would be locked permanently with no product-side recovery.
    if (input.id === ctx.actor.userId) {
      throw new ActionError(400, "cannot_disable_self");
    }

    // We cannot enumerate and delete this user's KV sessions (KV has no
    // list-by-user), so disabling flips `users.status` and bumps the session
    // version. Both take effect immediately: `requireAuth` re-checks status on
    // every request and rejects any session whose version is now stale.
    //
    // The shared last-admin predicate makes this legacy path as safe as
    // `member.update`: two admins disabling each other concurrently leave one
    // active, and the loser gets `409 last_admin`.
    const results = await rawActionDb(ctx.db).batch([
      ctx.db
        .update(users)
        .set({
          status: "disabled",
          sessionVersion: sql`${users.sessionVersion} + 1`,
        })
        .where(
          and(
            eq(users.id, input.id),
            lastAdminGuard(ctx.actor.tenantId, input.id),
          ),
        ),
    ]);
    if (results[0]?.meta.changes === 0) {
      throw new ActionError(409, "last_admin");
    }

    return { ok: true };
  },
});
