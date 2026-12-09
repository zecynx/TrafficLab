import type { SessionStore } from "../ports";
import { generateToken } from "./tokens";

/** Sessions live for 7 days; every renewal resets the KV expiration. */
export const SESSION_TTL_SECONDS = 604_800;

/**
 * Session storage allows only one write per key per second, so sliding renewal
 * is throttled to at most once per hour.
 */
export const SESSION_RENEWAL_INTERVAL_MS = 3_600_000;

const SESSION_KEY_PREFIX = "sess:";

export interface SessionData {
  userId: string;
  tenantId: string;
  lastRenewedAt: number;
  /** Snapshot of `users.session_version`; a mismatch revokes the session. */
  sessionVersion: number;
}

function sessionKey(token: string): string {
  return `${SESSION_KEY_PREFIX}${token}`;
}

/** Create a session and return its opaque token. */
export async function createSession(
  store: SessionStore,
  data: Omit<SessionData, "lastRenewedAt" | "sessionVersion"> & {
    sessionVersion?: number;
  },
): Promise<string> {
  const token = generateToken();
  const session: SessionData = {
    ...data,
    sessionVersion: data.sessionVersion ?? 0,
    lastRenewedAt: 0,
  };
  await store.put(sessionKey(token), JSON.stringify(session), {
    expirationTtl: SESSION_TTL_SECONDS,
  });
  return token;
}

/** Read a session without extending its lifetime. */
export async function readSession(
  store: SessionStore,
  token: string,
): Promise<SessionData | null> {
  const raw = await store.get(sessionKey(token));
  if (raw === null) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<SessionData>;
    if (
      typeof parsed.userId !== "string" ||
      typeof parsed.tenantId !== "string" ||
      typeof parsed.lastRenewedAt !== "number" ||
      (parsed.sessionVersion !== undefined &&
        typeof parsed.sessionVersion !== "number")
    ) {
      return null;
    }
    return {
      userId: parsed.userId,
      tenantId: parsed.tenantId,
      lastRenewedAt: parsed.lastRenewedAt,
      // Sessions created before versioning default to 0, matching the
      // `users.session_version` column default.
      sessionVersion: parsed.sessionVersion ?? 0,
    };
  } catch {
    return null;
  }
}

/**
 * Read a session and extend it with a sliding expiration, at most once per
 * `SESSION_RENEWAL_INTERVAL_MS`. Renewal is best-effort: a failed write is
 * logged and the session is still returned so the request can proceed.
 */
export async function readSessionWithRenewal(
  store: SessionStore,
  token: string,
): Promise<{ session: SessionData; renewed: boolean } | null> {
  const session = await readSession(store, token);
  if (session === null) return null;

  const now = Date.now();
  if (now - session.lastRenewedAt < SESSION_RENEWAL_INTERVAL_MS) {
    return { session, renewed: false };
  }

  const renewedSession: SessionData = { ...session, lastRenewedAt: now };
  try {
    await store.put(sessionKey(token), JSON.stringify(renewedSession), {
      expirationTtl: SESSION_TTL_SECONDS,
    });
    return { session: renewedSession, renewed: true };
  } catch (error) {
    // Never log the token: it is a bearer credential.
    console.error("Failed to renew session", error);
    return { session, renewed: false };
  }
}

/** Destroy a session. Deleting an unknown token is a no-op. */
export async function destroySession(
  store: SessionStore,
  token: string,
): Promise<void> {
  await store.delete(sessionKey(token));
}
