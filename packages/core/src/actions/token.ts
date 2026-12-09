import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { API_TOKEN_PREFIX, generateToken, hashApiToken } from "../auth/tokens";
import { apiTokens, users } from "../db/schema";
import {
  ActionError,
  defineAction,
  rawActionDb,
  type RawStatementResult,
  type Actor,
  type Permission,
} from "./types";

/** Maximum number of active (non-revoked) API tokens a single user may hold. */
const API_TOKEN_LIMIT = 20;

/** Stored prefix is `tl_` plus the first seven hex chars (10 chars total). */
const TOKEN_PREFIX_LENGTH = 10;

/** Token management endpoints require a live session, never a token. */
const tokenManagementPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
  sessionOnly: true,
};

interface TokenSummary {
  id: string;
  name: string;
  prefix: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  /** Present only on tenant-wide admin listings. */
  userEmail?: string;
}

function requireUserId(actor: Actor): string {
  if (actor.userId === null) {
    throw new ActionError(401, "unauthorized");
  }
  return actor.userId;
}

export const createToken = defineAction<
  { name: string },
  { id: string; name: string; prefix: string; token: string }
>({
  name: "token.create",
  description: "Create a new API token for the current tenant.",
  input: z.object({ name: z.string().min(1).max(64) }),
  permission: tokenManagementPermission,
  trustDefault: "confirm",
  audit: { entity: "api_token", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const token = `${API_TOKEN_PREFIX}${generateToken()}`;
    const prefix = token.slice(0, TOKEN_PREFIX_LENGTH);
    const tokenHash = await hashApiToken(token);
    const id = crypto.randomUUID();
    const userId = requireUserId(ctx.actor);
    const tenantId = ctx.actor.tenantId;

    // Atomic insert guarded by the user's active-token count, so concurrent
    // creators cannot exceed API_TOKEN_LIMIT and revoked tokens never consume
    // quota. `created_at` falls back to its `unixepoch()` default.
    const result = await rawActionDb(ctx.db).run(sql`
      INSERT INTO api_tokens (id, tenant_id, user_id, name, prefix, token_hash)
      SELECT ${id}, ${tenantId}, ${userId}, ${input.name}, ${prefix}, ${tokenHash}
      WHERE (
        SELECT COUNT(*) FROM api_tokens
        WHERE user_id = ${userId} AND revoked_at IS NULL
      ) < ${API_TOKEN_LIMIT}
    `);

    if ((result as RawStatementResult).meta.changes === 0) {
      throw new ActionError(429, "token_limit");
    }

    // The plaintext token is returned exactly once, here.
    return { id, name: input.name, prefix, token };
  },
});

export const listTokens = defineAction<{ all?: boolean }, TokenSummary[]>({
  name: "token.list",
  description: "List the current user's API tokens, or the tenant's for admins.",
  input: z.object({ all: z.boolean().optional() }),
  permission: tokenManagementPermission,
  trustDefault: "auto",
  audit: { entity: "api_token", mode: "summary" },
  handler: async (ctx, input) => {
    const columns = {
      id: apiTokens.id,
      name: apiTokens.name,
      prefix: apiTokens.prefix,
      createdAt: apiTokens.createdAt,
      lastUsedAt: apiTokens.lastUsedAt,
      revokedAt: apiTokens.revokedAt,
    };

    // Only tenant admins may widen the view; every other role's `all` is
    // silently ignored so the flag never leaks another member's tokens.
    if (input.all === true && ctx.actor.role === "tenant_admin") {
      return ctx.db
        .select({ ...columns, userEmail: users.email })
        .from(apiTokens)
        .innerJoin(users, eq(users.id, apiTokens.userId))
        .where(eq(apiTokens.tenantId, ctx.actor.tenantId));
    }

    return ctx.db
      .select(columns)
      .from(apiTokens)
      .where(
        and(
          eq(apiTokens.tenantId, ctx.actor.tenantId),
          eq(apiTokens.userId, requireUserId(ctx.actor)),
        ),
      );
  },
});

export const revokeToken = defineAction({
  name: "token.revoke",
  description: "Revoke an API token by id: own tokens, or any for tenant admins.",
  input: z.object({ id: z.string() }),
  permission: tokenManagementPermission,
  trustDefault: "confirm",
  audit: { entity: "api_token" },
  handler: async (ctx, input) => {
    // Load ownership first: a member may only revoke their own tokens, while a
    // tenant admin may revoke anyone's. Someone else's token is indistinguishable
    // from a missing one (404) so ids cannot be probed.
    const [token] = await ctx.db
      .select({ userId: apiTokens.userId })
      .from(apiTokens)
      .where(
        and(
          eq(apiTokens.id, input.id),
          eq(apiTokens.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);

    if (
      token === undefined ||
      (token.userId !== ctx.actor.userId && ctx.actor.role !== "tenant_admin")
    ) {
      throw new ActionError(404, "not_found");
    }

    const result = await ctx.db
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(apiTokens.id, input.id),
          eq(apiTokens.tenantId, ctx.actor.tenantId),
          isNull(apiTokens.revokedAt),
        ),
      );

    // No matching live token: already revoked, or belongs to another tenant.
    if ((result as RawStatementResult).meta.changes === 0) {
      throw new ActionError(404, "not_found");
    }

    return { ok: true };
  },
});
