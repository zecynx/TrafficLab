/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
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

const password = "correct-horse-battery-staple";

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

/** The `tl_session=<token>` cookie pair from a register response. */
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
    password,
  });
  expect(res.status).toBe(200);
  return sessionCookieOf(res);
}

/** Insert a member of `tenantId` directly and return their session cookie. */
async function addMember(
  tenantId: string,
  role: "tenant_admin" | "experimenter" | "viewer",
  email: string,
  name: string,
): Promise<string> {
  const userId = crypto.randomUUID();
  await db.insert(users).values({
    id: userId,
    email,
    name,
    passwordHash: "unused",
    status: "active",
  });
  await db.insert(memberships).values({
    id: crypto.randomUUID(),
    userId,
    tenantId,
    role,
  });
  const session = await createSession(testEnv.SESSIONS, { userId, tenantId });
  return `${SESSION_COOKIE}=${session}`;
}

function createToken(cookie: string, name = "cli"): Promise<Response> {
  return postJson("/api/actions/token.create", { name }, { cookie });
}

function listTokens(
  cookie: string,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return postJson("/api/actions/token.list", body, { cookie });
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

describe("token actions via HTTP bridge", () => {
  it("create returns plaintext once; list shows prefix only; auth with token works", async () => {
    const cookie = await register();

    const created = await createToken(cookie, "cli");
    expect(created.status).toBe(200);
    const body = (await created.json()) as {
      id: string;
      name: string;
      prefix: string;
      token: string;
    };
    expect(body.name).toBe("cli");
    expect(body.id).toEqual(expect.any(String));
    expect(body.token).toMatch(/^tl_[0-9a-f]{64}$/);
    expect(body.prefix).toBe(body.token.slice(0, 10));

    const listRes = await postJson("/api/actions/token.list", {}, { cookie });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]!.name).toBe("cli");
    expect(list[0]!.prefix).toBe(body.prefix);
    expect(list[0]!.token).toBeUndefined();

    const me = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { authorization: `Bearer ${body.token}` },
    });
    expect(me.status).toBe(200);
  });

  it("token credential calling token.create or token.list → 403 session_required", async () => {
    const cookie = await register();
    const { token } = (await (await createToken(cookie, "cli")).json()) as {
      token: string;
    };

    const create = await postJson(
      "/api/actions/token.create",
      { name: "nope" },
      { authorization: `Bearer ${token}` },
    );
    expect(create.status).toBe(403);
    expect(await create.json()).toEqual({ error: "session_required" });

    const tokenList = await postJson(
      "/api/actions/token.list",
      {},
      { authorization: `Bearer ${token}` },
    );
    expect(tokenList.status).toBe(403);
    expect(await tokenList.json()).toEqual({ error: "session_required" });
  });

  it("revoke is idempotent-safe; second revoke and unknown id → 404; cross-tenant id → 404", async () => {
    const cookie = await register();
    const { id } = (await (await createToken(cookie, "cli")).json()) as {
      id: string;
    };

    const first = await postJson("/api/actions/token.revoke", { id }, { cookie });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });

    const second = await postJson("/api/actions/token.revoke", { id }, { cookie });
    expect(second.status).toBe(404);
    expect(await second.json()).toEqual({ error: "not_found" });

    const fake = await postJson(
      "/api/actions/token.revoke",
      { id: crypto.randomUUID() },
      { cookie },
    );
    expect(fake.status).toBe(404);
    expect(await fake.json()).toEqual({ error: "not_found" });

    // A second tenant must not be able to revoke the first tenant's token id.
    // Insert the second tenant's rows directly (setup_state already consumed).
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
    const bSession = await createSession(testEnv.SESSIONS, {
      userId: bUserId,
      tenantId: bTenantId,
    });
    const cross = await postJson(
      "/api/actions/token.revoke",
      { id },
      { cookie: `${SESSION_COOKIE}=${bSession}` },
    );
    expect(cross.status).toBe(404);
    expect(await cross.json()).toEqual({ error: "not_found" });
  });

  it("21st token → 429 token_limit", async () => {
    const cookie = await register();
    for (let i = 0; i < 20; i++) {
      const res = await createToken(cookie, `tok-${i}`);
      expect(res.status).toBe(200);
    }

    const over = await createToken(cookie, "overflow");
    expect(over.status).toBe(429);
    expect(await over.json()).toEqual({ error: "token_limit" });
  });

  it("two users in the same tenant each get their own 20-token quota", async () => {
    const cookie = await register();
    const [tenant] = await db.select({ id: tenants.id }).from(tenants);
    expect(tenant).toBeDefined();

    // A second user in the same tenant (invited, not bootstrapped).
    const secondUserId = crypto.randomUUID();
    await db.insert(users).values({
      id: secondUserId,
      email: "b@example.com",
      name: "B",
      passwordHash: "unused",
      status: "active",
    });
    await db.insert(memberships).values({
      id: crypto.randomUUID(),
      userId: secondUserId,
      tenantId: tenant!.id,
      role: "experimenter",
    });
    const secondSession = await createSession(testEnv.SESSIONS, {
      userId: secondUserId,
      tenantId: tenant!.id,
    });
    const secondCookie = `${SESSION_COOKIE}=${secondSession}`;

    // The admin reaches their own quota.
    for (let i = 0; i < 20; i++) {
      expect((await createToken(cookie, `admin-${i}`)).status).toBe(200);
    }
    expect((await createToken(cookie, "admin-overflow")).status).toBe(429);

    // The second user still has their own full quota. A per-tenant limit would
    // already be exhausted by the admin's 20 tokens, so the first create here
    // would 429.
    for (let i = 0; i < 20; i++) {
      expect((await createToken(secondCookie, `second-${i}`)).status).toBe(200);
    }
    expect((await createToken(secondCookie, "second-overflow")).status).toBe(429);
  });

  it("revoked tokens do not consume quota; 21st create succeeds after revoke", async () => {
    const cookie = await register();

    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const res = await createToken(cookie, `tok-${i}`);
      expect(res.status).toBe(200);
      ids.push(((await res.json()) as { id: string }).id);
    }

    // Revoke all 20 so the quota frees up.
    for (const id of ids) {
      const res = await postJson("/api/actions/token.revoke", { id }, { cookie });
      expect(res.status).toBe(200);
    }

    // The 21st create succeeds now that all prior tokens are revoked.
    const again = await createToken(cookie, "again");
    expect(again.status).toBe(200);
  });

  it("every role can create tokens; the default list is own-only", async () => {
    const adminCookie = await register();
    const [tenant] = await db.select({ id: tenants.id }).from(tenants);
    const experimenterCookie = await addMember(
      tenant!.id,
      "experimenter",
      "exp@example.com",
      "E",
    );
    const viewerCookie = await addMember(
      tenant!.id,
      "viewer",
      "viewer@example.com",
      "V",
    );

    expect((await createToken(adminCookie, "admin-token")).status).toBe(200);
    expect((await createToken(experimenterCookie, "exp-token")).status).toBe(200);
    expect((await createToken(viewerCookie, "viewer-token")).status).toBe(200);

    const cases = [
      { cookie: adminCookie, name: "admin-token" },
      { cookie: experimenterCookie, name: "exp-token" },
      { cookie: viewerCookie, name: "viewer-token" },
    ] as const;

    for (const { cookie, name } of cases) {
      const res = await listTokens(cookie);
      expect(res.status).toBe(200);
      const list = (await res.json()) as Array<Record<string, unknown>>;
      expect(list.map((row) => row.name)).toEqual([name]);
      expect(list[0]!.userEmail).toBeUndefined();
    }
  });

  it("non-admin all:true is ignored and still lists only their own tokens", async () => {
    const adminCookie = await register();
    const [tenant] = await db.select({ id: tenants.id }).from(tenants);
    const experimenterCookie = await addMember(
      tenant!.id,
      "experimenter",
      "exp@example.com",
      "E",
    );
    const viewerCookie = await addMember(
      tenant!.id,
      "viewer",
      "viewer@example.com",
      "V",
    );

    expect((await createToken(adminCookie, "admin-token")).status).toBe(200);
    expect((await createToken(experimenterCookie, "exp-token")).status).toBe(200);
    expect((await createToken(viewerCookie, "viewer-token")).status).toBe(200);

    for (const { cookie, name } of [
      { cookie: experimenterCookie, name: "exp-token" },
      { cookie: viewerCookie, name: "viewer-token" },
    ] as const) {
      const res = await listTokens(cookie, { all: true });
      expect(res.status).toBe(200);
      const list = (await res.json()) as Array<Record<string, unknown>>;
      expect(list.map((row) => row.name)).toEqual([name]);
      expect(list[0]!.userEmail).toBeUndefined();
    }
  });

  it("admin all:true lists the whole tenant with each token's owner email", async () => {
    const adminCookie = await register();
    const [tenant] = await db.select({ id: tenants.id }).from(tenants);
    const experimenterCookie = await addMember(
      tenant!.id,
      "experimenter",
      "exp@example.com",
      "E",
    );
    const viewerCookie = await addMember(
      tenant!.id,
      "viewer",
      "viewer@example.com",
      "V",
    );

    expect((await createToken(adminCookie, "admin-token")).status).toBe(200);
    expect((await createToken(experimenterCookie, "exp-token")).status).toBe(200);
    expect((await createToken(viewerCookie, "viewer-token")).status).toBe(200);

    const res = await listTokens(adminCookie, { all: true });
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(3);
    const owners = Object.fromEntries(list.map((row) => [row.name, row.userEmail]));
    expect(owners).toEqual({
      "admin-token": "a@example.com",
      "exp-token": "exp@example.com",
      "viewer-token": "viewer@example.com",
    });

    // The admin's default view is still own-only.
    const own = await listTokens(adminCookie);
    expect(own.status).toBe(200);
    const ownList = (await own.json()) as Array<Record<string, unknown>>;
    expect(ownList.map((row) => row.name)).toEqual(["admin-token"]);
  });

  it("experimenter cannot revoke another member's token; admin can", async () => {
    const adminCookie = await register();
    const [tenant] = await db.select({ id: tenants.id }).from(tenants);
    const ownerCookie = await addMember(
      tenant!.id,
      "experimenter",
      "owner@example.com",
      "Owner",
    );
    const peerCookie = await addMember(
      tenant!.id,
      "experimenter",
      "peer@example.com",
      "Peer",
    );

    const created = (await (
      await createToken(ownerCookie, "owner-token")
    ).json()) as { id: string };

    const denied = await postJson(
      "/api/actions/token.revoke",
      { id: created.id },
      { cookie: peerCookie },
    );
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual({ error: "not_found" });

    // The denied attempt must not have revoked the token.
    const ownerRes = await listTokens(ownerCookie);
    const ownerList = (await ownerRes.json()) as Array<{
      revokedAt: string | null;
    }>;
    expect(ownerList[0]!.revokedAt).toBeNull();

    const allowed = await postJson(
      "/api/actions/token.revoke",
      { id: created.id },
      { cookie: adminCookie },
    );
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ ok: true });
  });

  it("unknown action → 404 unknown_action; bad input → 400 invalid_params", async () => {
    const cookie = await register();

    const unknown = await postJson("/api/actions/nope", {}, { cookie });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "unknown_action" });

    const bad = await postJson("/api/actions/token.create", {}, { cookie });
    expect(bad.status).toBe(400);
    const body = (await bad.json()) as { error?: string; issues?: unknown[] };
    expect(body).toMatchObject({ error: "invalid_params" });
    expect(body.issues).toBeInstanceOf(Array);
  });

  it("malformed (non-JSON) body → 400 invalid_params", async () => {
    const cookie = await register();
    const res = await SELF.fetch("https://example.com/api/actions/token.create", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: "not json",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_params" });
  });
});
