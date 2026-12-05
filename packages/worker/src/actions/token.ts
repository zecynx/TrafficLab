import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { API_TOKEN_PREFIX, generateToken, hashApiToken } from "../auth/crypto";
import { apiTokens } from "../db/schema";
import {
  ActionError,
  defineAction,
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
  roles: ["tenant_admin", "experimenter"],
  sessionOnly: true,
};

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
    const result = await ctx.db.run(sql`
      INSERT INTO api_tokens (id, tenant_id, user_id, name, prefix, token_hash)
      SELECT ${id}, ${tenantId}, ${userId}, ${input.name}, ${prefix}, ${tokenHash}
      WHERE (
        SELECT COUNT(*) FROM api_tokens
        WHERE user_id = ${userId} AND revoked_at IS NULL
      ) < ${API_TOKEN_LIMIT}
    `);

    if (result.meta.changes === 0) {
      throw new ActionError(429, "token_limit");
    }

    // The plaintext token is returned exactly once, here.
    return { id, name: input.name, prefix, token };
  },
});

export const listTokens = defineAction({
  name: "token.list",
  description: "List the current tenant's API tokens.",
  input: z.object({}),
  permission: tokenManagementPermission,
  trustDefault: "auto",
  audit: { entity: "api_token", mode: "summary" },
  handler: async (ctx) => {
    return ctx.db
      .select({
        id: apiTokens.id,
        name: apiTokens.name,
        prefix: apiTokens.prefix,
        createdAt: apiTokens.createdAt,
        lastUsedAt: apiTokens.lastUsedAt,
        revokedAt: apiTokens.revokedAt,
      })
      .from(apiTokens)
      .where(eq(apiTokens.tenantId, ctx.actor.tenantId));
  },
});

export const revokeToken = defineAction({
  name: "token.revoke",
  description: "Revoke an API token by id.",
  input: z.object({ id: z.string() }),
  permission: tokenManagementPermission,
  trustDefault: "confirm",
  audit: { entity: "api_token" },
  handler: async (ctx, input) => {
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
    if (result.meta.changes === 0) {
      throw new ActionError(404, "not_found");
    }

    return { ok: true };
  },
});
