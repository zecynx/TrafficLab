import { and, eq, isNull } from "drizzle-orm";
import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import type { Actor } from "../actions/types";
import { API_TOKEN_PREFIX, hashApiToken } from "../auth/crypto";
import { readSessionWithRenewal, SESSION_TTL_SECONDS } from "../auth/session";
import { createDb, type DrizzleDb } from "../db/client";
import {
  apiTokens,
  memberships,
  users,
  type MembershipRole,
} from "../db/schema";
import type { Env } from "../env";

export const SESSION_COOKIE = "tl_session";

/** Throttle token `last_used_at` writes to once per hour (KV/D1 write budget). */
const LAST_USED_WRITE_INTERVAL_MS = 3_600_000;

export interface AuthVariables {
  actor?: Actor;
  tenantId?: string;
}

export type AppEnv = { Bindings: Env; Variables: AuthVariables };

export function buildSessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

/** Re-check `users.status` on every request so disabling a user revokes both
 * credential types immediately, even with a still-valid KV session/token.
 * Returns the current session version for session comparison. */
async function findActiveUser(
  db: DrizzleDb,
  userId: string,
): Promise<{ sessionVersion: number } | null> {
  const [user] = await db
    .select({ status: users.status, sessionVersion: users.sessionVersion })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (user === undefined || user.status !== "active") return null;
  return { sessionVersion: user.sessionVersion };
}

async function findMembershipRole(
  db: DrizzleDb,
  userId: string,
  tenantId: string,
): Promise<MembershipRole | null> {
  const [membership] = await db
    .select({ role: memberships.role })
    .from(memberships)
    .where(
      and(eq(memberships.userId, userId), eq(memberships.tenantId, tenantId)),
    )
    .limit(1);
  return membership?.role ?? null;
}

async function touchTokenUsage(
  db: DrizzleDb,
  token: { id: string; lastUsedAt: Date | null },
): Promise<void> {
  const now = Date.now();
  if (
    token.lastUsedAt !== null &&
    now - token.lastUsedAt.getTime() < LAST_USED_WRITE_INTERVAL_MS
  ) {
    return;
  }
  try {
    await db
      .update(apiTokens)
      .set({ lastUsedAt: new Date(now) })
      .where(eq(apiTokens.id, token.id));
  } catch (error) {
    // Usage bookkeeping is best-effort; the credential is still valid.
    console.error("api token last_used_at update failed", error);
  }
}

async function resolveTokenActor(
  db: DrizzleDb,
  token: string,
): Promise<Actor | null> {
  if (token === "" || !token.startsWith(API_TOKEN_PREFIX)) return null;

  const tokenHash = await hashApiToken(token);
  const [apiToken] = await db
    .select()
    .from(apiTokens)
    .where(
      and(eq(apiTokens.tokenHash, tokenHash), isNull(apiTokens.revokedAt)),
    )
    .limit(1);
  if (apiToken === undefined) return null;

  if ((await findActiveUser(db, apiToken.userId)) === null) return null;
  const role = await findMembershipRole(db, apiToken.userId, apiToken.tenantId);
  if (role === null) return null;

  await touchTokenUsage(db, apiToken);
  return {
    type: "token",
    userId: apiToken.userId,
    tenantId: apiToken.tenantId,
    role,
    authMethod: "token",
  };
}

async function resolveSessionActor(
  db: DrizzleDb,
  kv: KVNamespace,
  token: string,
): Promise<Actor | null> {
  const result = await readSessionWithRenewal(kv, token);
  if (result === null) return null;

  const { session } = result;
  const user = await findActiveUser(db, session.userId);
  if (user === null || user.sessionVersion !== session.sessionVersion) {
    return null;
  }
  const role = await findMembershipRole(db, session.userId, session.tenantId);
  if (role === null) return null;

  return {
    type: "user",
    userId: session.userId,
    tenantId: session.tenantId,
    role,
    authMethod: "session",
  };
}

async function resolveActor(
  c: Context<AppEnv>,
  db: DrizzleDb,
): Promise<Actor | null> {
  try {
    const authorization = c.req.header("authorization");
    if (authorization?.toLowerCase().startsWith("bearer ")) {
      // Bearer credentials take priority: a bad token never falls back to a
      // still-present cookie.
      return await resolveTokenActor(db, authorization.slice(7).trim());
    }

    const token = getCookie(c, SESSION_COOKIE);
    if (token === undefined || token === "") return null;
    return await resolveSessionActor(db, c.env.SESSIONS, token);
  } catch (error) {
    // Authentication must never turn into a 500.
    console.error("auth resolution failed", error);
    return null;
  }
}

/**
 * Dual-credential authentication. Bearer `tl_...` first, then the KV session
 * cookie. Both branches re-check `users.status` on every request so disabling a
 * user takes effect immediately even with a live session. Sessions also compare
 * the stored `sessionVersion` against the user row so password resets revoke
 * old cookies; API tokens have no session version and ignore it.
 */
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const actor = await resolveActor(c, createDb(c.env));
  if (actor === null) return c.json({ error: "unauthorized" }, 401);

  c.set("actor", actor);
  await next();
});

/** Reject API-token actors on routes that must prove a live session. */
export const requireSession = createMiddleware<AppEnv>(async (c, next) => {
  const actor = c.get("actor");
  if (actor === undefined) return c.json({ error: "unauthorized" }, 401);
  if (actor.authMethod === "token") {
    return c.json({ error: "session_required" }, 403);
  }
  await next();
});

/** Require the actual membership row (not just the cached actor role). */
export function requireRole(...roles: MembershipRole[]) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const actor = c.get("actor");
    if (actor === undefined || actor.userId === null) {
      return c.json({ error: "unauthorized" }, 401);
    }

    const role = await findMembershipRole(
      createDb(c.env),
      actor.userId,
      actor.tenantId,
    );
    if (role === null || !roles.includes(role)) {
      return c.json({ error: "forbidden" }, 403);
    }

    await next();
  });
}
