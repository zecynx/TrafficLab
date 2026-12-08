/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client";
import {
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

const adminPassword = "correct-horse-battery-staple";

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
    name: "A",
    email: "a@example.com",
    password: adminPassword,
  });
  expect(res.status).toBe(200);
  return sessionCookieOf(res);
}

async function login(email: string, password: string): Promise<string> {
  const res = await postJson("/api/auth/login", { email, password });
  expect(res.status).toBe(200);
  return sessionCookieOf(res);
}

function invite(
  cookie: string,
  body: { email: string; name: string; role: "experimenter" | "viewer" },
): Promise<Response> {
  return postJson("/api/actions/member.invite", body, { cookie });
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("member actions via HTTP bridge", () => {
  it("invite returns initialPassword once and login with it works", async () => {
    const cookie = await register();

    const invited = await invite(cookie, {
      email: "invitee@example.com",
      name: "Invitee",
      role: "experimenter",
    });
    expect(invited.status).toBe(200);
    const body = (await invited.json()) as {
      id: string;
      email: string;
      name: string;
      role: string;
      initialPassword: string;
    };
    expect(body).toMatchObject({
      email: "invitee@example.com",
      name: "Invitee",
      role: "experimenter",
    });
    expect(body.id).toEqual(expect.any(String));
    expect(body.initialPassword).toHaveLength(12);

    // The plaintext password is never stored: only its hash is.
    const [row] = await db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.email, "invitee@example.com"));
    expect(row!.passwordHash).not.toContain(body.initialPassword);

    const memberCookie = await login("invitee@example.com", body.initialPassword);
    const me = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { cookie: memberCookie },
    });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ role: "experimenter" });
  });

  it("duplicate email → 409 email_taken", async () => {
    const cookie = await register();

    const first = await invite(cookie, {
      email: "dup@example.com",
      name: "Dup",
      role: "viewer",
    });
    expect(first.status).toBe(200);

    const second = await invite(cookie, {
      email: "dup@example.com",
      name: "Dup2",
      role: "viewer",
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "email_taken" });
  });

  it("experimenter role calling member.invite → 403 forbidden", async () => {
    const cookie = await register();

    const invited = await invite(cookie, {
      email: "exp@example.com",
      name: "Exp",
      role: "experimenter",
    });
    const { initialPassword } = (await invited.json()) as {
      initialPassword: string;
    };
    const expCookie = await login("exp@example.com", initialPassword);

    const res = await invite(expCookie, {
      email: "nope@example.com",
      name: "Nope",
      role: "viewer",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });

  it("disable immediately invalidates the member's session", async () => {
    const cookie = await register();

    const invited = await invite(cookie, {
      email: "viewer@example.com",
      name: "Viewer",
      role: "viewer",
    });
    const { id, initialPassword } = (await invited.json()) as {
      id: string;
      initialPassword: string;
    };
    const memberCookie = await login("viewer@example.com", initialPassword);
    expect(
      (await SELF.fetch("https://example.com/api/auth/me", {
        headers: { cookie: memberCookie },
      })).status,
    ).toBe(200);

    const disabled = await postJson(
      "/api/actions/member.disable",
      { id },
      { cookie },
    );
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({ ok: true });

    const me = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { cookie: memberCookie },
    });
    expect(me.status).toBe(401);
    expect(await me.json()).toEqual({ error: "unauthorized" });
  });

  it("resetPassword returns a new initialPassword that logs in", async () => {
    const cookie = await register();

    const invited = await invite(cookie, {
      email: "reset@example.com",
      name: "Reset",
      role: "viewer",
    });
    const { id, initialPassword } = (await invited.json()) as {
      id: string;
      initialPassword: string;
    };

    const res = await postJson(
      "/api/actions/member.resetPassword",
      { id },
      { cookie },
    );
    expect(res.status).toBe(200);
    const { initialPassword: newPassword } = (await res.json()) as {
      initialPassword: string;
    };
    expect(newPassword).toHaveLength(12);
    expect(newPassword).not.toBe(initialPassword);

    const memberCookie = await login("reset@example.com", newPassword);
    expect(
      (await SELF.fetch("https://example.com/api/auth/me", {
        headers: { cookie: memberCookie },
      })).status,
    ).toBe(200);
  });

  it("resetPassword immediately invalidates the member's existing session", async () => {
    const cookie = await register();

    const invited = await invite(cookie, {
      email: "reset-session@example.com",
      name: "ResetSession",
      role: "viewer",
    });
    const { id, initialPassword } = (await invited.json()) as {
      id: string;
      initialPassword: string;
    };
    const oldCookie = await login("reset-session@example.com", initialPassword);
    expect(
      (await SELF.fetch("https://example.com/api/auth/me", {
        headers: { cookie: oldCookie },
      })).status,
    ).toBe(200);

    const res = await postJson(
      "/api/actions/member.resetPassword",
      { id },
      { cookie },
    );
    expect(res.status).toBe(200);
    const { initialPassword: newPassword } = (await res.json()) as {
      initialPassword: string;
    };

    const stale = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { cookie: oldCookie },
    });
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: "unauthorized" });

    const freshCookie = await login("reset-session@example.com", newPassword);
    expect(
      (await SELF.fetch("https://example.com/api/auth/me", {
        headers: { cookie: freshCookie },
      })).status,
    ).toBe(200);
  });

  it("resetPassword on unknown id → 404 not_found", async () => {
    const cookie = await register();

    const res = await postJson(
      "/api/actions/member.resetPassword",
      { id: crypto.randomUUID() },
      { cookie },
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("admin cannot disable their own account → 400 cannot_disable_self", async () => {
    const cookie = await register();
    const [self] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, "a@example.com"));
    expect(self).toBeDefined();

    const res = await postJson(
      "/api/actions/member.disable",
      { id: self!.id },
      { cookie },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "cannot_disable_self" });
  });

  it("list returns tenant members with id, email, name, role, status, createdAt", async () => {
    const cookie = await register();
    await invite(cookie, { email: "m1@example.com", name: "M1", role: "experimenter" });
    await invite(cookie, { email: "m2@example.com", name: "M2", role: "viewer" });

    const res = await postJson("/api/actions/member.list", {}, { cookie });
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(3); // admin + two invited members

    const m1 = list.find((m) => m.email === "m1@example.com");
    expect(m1).toMatchObject({
      name: "M1",
      role: "experimenter",
      status: "active",
    });
    expect(m1!.id).toEqual(expect.any(String));
    expect(m1!.createdAt).toEqual(expect.any(String));
  });

  it("resetPassword/disable on another tenant's member id → 404 not_found", async () => {
    const cookie = await register();

    // Insert a second tenant's user + membership directly (setup already done).
    const bUserId = crypto.randomUUID();
    const bTenantId = crypto.randomUUID();
    await db.insert(tenants).values({ id: bTenantId, name: "B 的团队" });
    await db.insert(users).values({
      id: bUserId,
      email: "b@example.com",
      name: "B",
      passwordHash: "unused",
      status: "active",
    });
    await db.insert(memberships).values({
      id: crypto.randomUUID(),
      userId: bUserId,
      tenantId: bTenantId,
      role: "tenant_admin",
    });

    const reset = await postJson(
      "/api/actions/member.resetPassword",
      { id: bUserId },
      { cookie },
    );
    expect(reset.status).toBe(404);
    expect(await reset.json()).toEqual({ error: "not_found" });

    const disable = await postJson(
      "/api/actions/member.disable",
      { id: bUserId },
      { cookie },
    );
    expect(disable.status).toBe(404);
    expect(await disable.json()).toEqual({ error: "not_found" });
  });
});
