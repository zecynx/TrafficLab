/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { withServices } from "@trafficlab/core/runtime/services";
import { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashApiToken, hashPassword, verifyPassword } from "../src/auth/crypto";
import { readSession } from "../src/auth/session";
import { createDb } from "../src/db/client";
import {
  apiTokens,
  auditLogs,
  memberships,
  setupState,
  tenants,
  users,
} from "../src/db/schema";
import type { Env } from "../src/env";
import {
  requireAuth,
  requireRole,
  requireSession,
  SESSION_COOKIE,
  type AppEnv,
} from "../src/middleware/auth";
import { buildServices } from "../src/index";
import { bootstrapTenant } from "../src/routes/auth";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";
const passwords = { hash: hashPassword, verify: verifyPassword };

function postJson(path: string, body: unknown, cookie?: string): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie === undefined ? {} : { cookie }),
    },
    body: JSON.stringify(body),
  });
}

function getWithCookie(path: string, cookie: string): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, { headers: { cookie } });
}

async function register(
  name: string,
  email: string,
): Promise<{ response: Response; cookie: string }> {
  const response = await postJson("/api/auth/register", { name, email, password });
  return { response, cookie: sessionCookieOf(response) };
}

/** All Set-Cookie header values from a response, including multiple headers. */
function setCookiesOf(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const values = headers.getSetCookie?.() ?? [];
  if (values.length === 0) {
    const single = res.headers.get("set-cookie");
    if (single !== null) values.push(single);
  }
  return values;
}

/** The full `tl_session=...` Set-Cookie header (attributes included). */
function sessionSetCookieOf(res: Response): string {
  const cookie = setCookiesOf(res).find((value) =>
    value.startsWith(`${SESSION_COOKIE}=`),
  );
  if (cookie === undefined) {
    throw new Error(`response has no ${SESSION_COOKIE} Set-Cookie header`);
  }
  return cookie;
}

/** The `tl_session=<token>` cookie pair, ready to send in a Cookie header. */
function sessionCookieOf(res: Response): string {
  return sessionSetCookieOf(res).split(";")[0];
}

/** The raw session token from a response's Set-Cookie header. */
function sessionTokenOf(res: Response): string {
  return sessionCookieOf(res).slice(SESSION_COOKIE.length + 1);
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  // Child rows first, then parents; setup_state resets bootstrap.
  await db.delete(auditLogs);
  await db.delete(apiTokens);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("auth", () => {
  it("first register bootstraps tenant and sets cookie; second register → 403 registration_closed", async () => {
    expect(
      await (await SELF.fetch("https://example.com/api/setup/status")).json(),
    ).toEqual({ needsSetup: true });

    const { response, cookie } = await register("A", "a@example.com");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });

    const setCookie = sessionSetCookieOf(response);
    expect(setCookie).toContain(`${SESSION_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=604800");

    const me = await getWithCookie("/api/auth/me", cookie);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { name: "A", email: "a@example.com" },
      tenant: { name: "A 的团队" },
      role: "tenant_admin",
    });

    expect(
      await (await SELF.fetch("https://example.com/api/setup/status")).json(),
    ).toEqual({ needsSetup: false });

    const second = await postJson("/api/auth/register", {
      name: "B",
      email: "b@example.com",
      password,
    });
    expect(second.status).toBe(403);
    expect(await second.json()).toEqual({ error: "registration_closed" });
  });

  it("concurrent bootstrap conflict maps to 409 bootstrap_conflict", async () => {
    const first = await bootstrapTenant(
      db,
      { name: "A", email: "a@example.com", password },
      passwords,
    );
    expect(first.userId).toEqual(expect.any(String));
    expect(first.tenantId).toEqual(expect.any(String));

    // The second entrant loses the setup_state UNIQUE race even with a fresh
    // email, so this must map to bootstrap_conflict (not email_taken).
    await expect(
      bootstrapTenant(
        db,
        { name: "B", email: "b@example.com", password },
        passwords,
      ),
    ).rejects.toMatchObject({ status: 409, code: "bootstrap_conflict" });

    expect(await db.select().from(tenants)).toHaveLength(1);
    expect(await db.select().from(users)).toHaveLength(1);
    expect(await db.select().from(memberships)).toHaveLength(1);
  });

  it("email collision maps to 409 email_taken and rolls the batch back", async () => {
    await bootstrapTenant(
      db,
      { name: "A", email: "a@example.com", password },
      passwords,
    );
    // Only reachable with the sentinel absent (the route pre-check masks it),
    // but the service must still map the users.email UNIQUE violation.
    await db.delete(setupState);

    await expect(
      bootstrapTenant(
        db,
        { name: "B", email: "a@example.com", password },
        passwords,
      ),
    ).rejects.toMatchObject({ status: 409, code: "email_taken" });

    // The failed batch must not leak the sentinel/tenant inserts.
    expect(await db.select().from(setupState)).toHaveLength(0);
    expect(await db.select().from(tenants)).toHaveLength(1);
  });

  it("login does not distinguish unknown email vs wrong password", async () => {
    await register("A", "a@example.com");

    const unknown = await postJson("/api/auth/login", {
      email: "nobody@example.com",
      password,
    });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: "invalid_credentials" });

    const wrongPassword = await postJson("/api/auth/login", {
      email: "a@example.com",
      password: "not-the-password",
    });
    expect(wrongPassword.status).toBe(401);
    expect(await wrongPassword.json()).toEqual({ error: "invalid_credentials" });

    const ok = await postJson("/api/auth/login", {
      email: "a@example.com",
      password,
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect((await getWithCookie("/api/auth/me", sessionCookieOf(ok))).status).toBe(200);
  });

  it("disabled user's session is rejected immediately", async () => {
    const { cookie } = await register("A", "a@example.com");
    expect((await getWithCookie("/api/auth/me", cookie)).status).toBe(200);

    await db
      .update(users)
      .set({ status: "disabled" })
      .where(eq(users.email, "a@example.com"));

    const me = await getWithCookie("/api/auth/me", cookie);
    expect(me.status).toBe(401);
    expect(await me.json()).toEqual({ error: "unauthorized" });
  });

  it("session version mismatch rejects the old cookie; re-login restores access", async () => {
    const { cookie } = await register("A", "a@example.com");
    expect((await getWithCookie("/api/auth/me", cookie)).status).toBe(200);

    // Simulate a password reset / change bumping the user's session version.
    await db
      .update(users)
      .set({ sessionVersion: 1 })
      .where(eq(users.email, "a@example.com"));

    const stale = await getWithCookie("/api/auth/me", cookie);
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: "unauthorized" });

    const relogin = await postJson("/api/auth/login", {
      email: "a@example.com",
      password,
    });
    expect(relogin.status).toBe(200);
    expect(
      (await getWithCookie("/api/auth/me", sessionCookieOf(relogin))).status,
    ).toBe(200);
  });

  it("session version bump does not revoke API tokens", async () => {
    const { cookie } = await register("A", "a@example.com");
    const created = await postJson("/api/actions/token.create", { name: "cli" }, cookie);
    expect(created.status).toBe(200);
    const { token } = (await created.json()) as { token: string };

    await db
      .update(users)
      .set({ sessionVersion: 1 })
      .where(eq(users.email, "a@example.com"));

    // Tokens are a separate credential; only `users.status` gates them.
    const ok = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ok.status).toBe(200);
  });

  it("logout clears cookie and destroys session", async () => {
    const { response, cookie } = await register("A", "a@example.com");
    const token = sessionTokenOf(response);
    expect(await readSession(testEnv.SESSIONS, token)).not.toBeNull();

    const logout = await postJson("/api/auth/logout", {}, cookie);
    expect(logout.status).toBe(204);
    expect(sessionSetCookieOf(logout)).toContain("Max-Age=0");
    expect(await readSession(testEnv.SESSIONS, token)).toBeNull();

    expect((await getWithCookie("/api/auth/me", cookie)).status).toBe(401);
  });

  it("bearer token authenticates, records last_used_at, and revoked token is rejected", async () => {
    await register("A", "a@example.com");
    const [user] = await db.select().from(users);
    const [membership] = await db.select().from(memberships);

    const plaintext = `tl_${"a".repeat(64)}`;
    await db.insert(apiTokens).values({
      id: crypto.randomUUID(),
      tenantId: membership.tenantId,
      userId: user.id,
      name: "test",
      prefix: plaintext.slice(0, 10),
      tokenHash: await hashApiToken(plaintext),
    });

    const me = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { authorization: `Bearer ${plaintext}` },
    });
    expect(me.status).toBe(200);

    const [used] = await db.select().from(apiTokens);
    expect(used.lastUsedAt).not.toBeNull();

    await db.update(apiTokens).set({ revokedAt: new Date() });
    const rejected = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { authorization: `Bearer ${plaintext}` },
    });
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: "unauthorized" });
  });

  it("bearer token is rejected once the owning user is disabled", async () => {
    const { cookie } = await register("A", "a@example.com");

    const created = await postJson("/api/actions/token.create", { name: "cli" }, cookie);
    expect(created.status).toBe(200);
    const { token } = (await created.json()) as { token: string };

    // The token authenticates while the user is active.
    const ok = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ok.status).toBe(200);

    await db
      .update(users)
      .set({ status: "disabled" })
      .where(eq(users.email, "a@example.com"));

    const rejected = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: "unauthorized" });
  });

  it("invalid register body → 400 invalid_params with issues", async () => {
    const response = await postJson("/api/auth/register", {
      name: "A",
      email: "not-an-email",
      password,
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string; issues?: unknown[] };
    expect(body).toMatchObject({ error: "invalid_params" });
    expect(body.issues).toBeInstanceOf(Array);
  });
});

describe("middleware", () => {
  it("requireSession rejects token actors; requireRole enforces role", async () => {
    const { cookie } = await register("A", "a@example.com");
    const [user] = await db.select().from(users);
    const [membership] = await db.select().from(memberships);

    const app = new Hono<AppEnv>();
    app.use("*", withServices(buildServices));
    app.get("/session", requireAuth, requireSession, (c) => c.json({ ok: true }));
    app.get("/admin", requireAuth, requireRole("tenant_admin"), (c) => c.json({ ok: true }));
    app.get("/viewer", requireAuth, requireRole("viewer"), (c) => c.json({ ok: true }));

    const sessionOk = await app.request(
      "https://example.com/session",
      { headers: { cookie } },
      testEnv,
    );
    expect(sessionOk.status).toBe(200);

    const adminOk = await app.request(
      "https://example.com/admin",
      { headers: { cookie } },
      testEnv,
    );
    expect(adminOk.status).toBe(200);

    const viewerDenied = await app.request(
      "https://example.com/viewer",
      { headers: { cookie } },
      testEnv,
    );
    expect(viewerDenied.status).toBe(403);
    expect(await viewerDenied.json()).toEqual({ error: "forbidden" });

    const plaintext = `tl_${"a".repeat(64)}`;
    await db.insert(apiTokens).values({
      id: crypto.randomUUID(),
      tenantId: membership.tenantId,
      userId: user.id,
      name: "test",
      prefix: plaintext.slice(0, 10),
      tokenHash: await hashApiToken(plaintext),
    });

    const tokenDenied = await app.request(
      "https://example.com/session",
      { headers: { authorization: `Bearer ${plaintext}` } },
      testEnv,
    );
    expect(tokenDenied.status).toBe(403);
    expect(await tokenDenied.json()).toEqual({ error: "session_required" });
  });
});
