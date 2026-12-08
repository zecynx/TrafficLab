/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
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
import { SESSION_COOKIE } from "../src/middleware/auth";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const email = "account@example.com";
const password = "correct-horse-battery-staple";
const newPassword = "new-correct-horse-battery";

function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function getJson(
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, { headers });
}

/** The `tl_session=<token>` cookie pair from a response. */
function sessionCookieOf(res: Response): string {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const values = headers.getSetCookie?.() ?? [];
  const cookie = values.find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  if (cookie === undefined) {
    throw new Error("response has no session cookie");
  }
  return cookie.split(";")[0];
}

async function register(): Promise<string> {
  const res = await postJson("/api/auth/register", {
    name: "Account",
    email,
    password,
  });
  expect(res.status).toBe(200);
  return sessionCookieOf(res);
}

function loginAs(loginEmail: string, loginPassword: string): Promise<Response> {
  return postJson("/api/auth/login", {
    email: loginEmail,
    password: loginPassword,
  });
}

function login(loginPassword: string): Promise<Response> {
  return loginAs(email, loginPassword);
}

function me(cookie: string): Promise<Response> {
  return getJson("/api/auth/me", { cookie });
}

function meWithToken(token: string): Promise<Response> {
  return getJson("/api/auth/me", { authorization: `Bearer ${token}` });
}

function changePassword(
  cookie: string,
  body: { current_password: string; new_password: string },
): Promise<Response> {
  return postJson("/api/actions/account.changePassword", body, { cookie });
}

async function createToken(cookie: string): Promise<string> {
  const res = await postJson("/api/actions/token.create", { name: "cli" }, { cookie });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string };
  return body.token;
}

async function whoAmI(cookie: string): Promise<string> {
  const res = await me(cookie);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { user: { id: string } };
  return body.user.id;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(apiTokens);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("account.changePassword via HTTP bridge", () => {
  it("changes the password, revokes old sessions, and keeps API tokens valid", async () => {
    const cookie = await register();
    const userId = await whoAmI(cookie);
    const token = await createToken(cookie);

    const res = await changePassword(cookie, {
      current_password: password,
      new_password: newPassword,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    // The cookie minted before the change is rejected immediately.
    expect((await me(cookie)).status).toBe(401);

    // API tokens are versionless by design: they survive the change.
    expect((await meWithToken(token)).status).toBe(200);

    // Old credential no longer logs in; the new one does.
    expect((await login(password)).status).toBe(401);
    const newLogin = await login(newPassword);
    expect(newLogin.status).toBe(200);
    expect((await me(sessionCookieOf(newLogin))).status).toBe(200);

    // Audit is summary-mode and points at the acting user.
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "account.changePassword"));
    expect(audit).toMatchObject({
      entity: "user",
      entityId: userId,
      detail: null,
    });
  });

  it("rejects a wrong current password without touching the live session", async () => {
    const cookie = await register();

    const res = await changePassword(cookie, {
      current_password: "not-the-password",
      new_password: newPassword,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_current_password" });

    // Neither the session nor the stored password changed.
    expect((await me(cookie)).status).toBe(200);
    expect((await login(password)).status).toBe(200);
  });

  it("rejects a new password shorter than eight characters", async () => {
    const cookie = await register();

    const res = await changePassword(cookie, {
      current_password: password,
      new_password: "short7!",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_params");

    // Validation failed before the handler, so the session is untouched.
    expect((await me(cookie)).status).toBe(200);
  });

  it("is available to a non-admin member", async () => {
    const adminCookie = await register();
    const inviteRes = await postJson(
      "/api/actions/member.invite",
      { email: "viewer@example.com", name: "Viewer", role: "viewer" },
      { cookie: adminCookie },
    );
    expect(inviteRes.status).toBe(200);
    const { initialPassword } = (await inviteRes.json()) as {
      initialPassword: string;
    };

    const viewerLogin = await loginAs("viewer@example.com", initialPassword);
    expect(viewerLogin.status).toBe(200);
    const viewerCookie = sessionCookieOf(viewerLogin);

    const res = await changePassword(viewerCookie, {
      current_password: initialPassword,
      new_password: newPassword,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    expect((await loginAs("viewer@example.com", newPassword)).status).toBe(200);
    expect((await me(viewerCookie)).status).toBe(401);
  });

  it("rejects a Bearer token credential with 403 session_required", async () => {
    const cookie = await register();
    const token = await createToken(cookie);

    const res = await postJson(
      "/api/actions/account.changePassword",
      { current_password: password, new_password: newPassword },
      { authorization: `Bearer ${token}` },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "session_required" });
  });
});
