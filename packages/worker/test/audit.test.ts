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
import type { MembershipRole } from "../src/db/schema";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const adminPassword = "correct-horse-battery-staple";

interface AuditRow {
  id: string;
  userId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  detail: unknown;
  createdAt: string;
}

interface AuditPage {
  rows: AuditRow[];
  nextCursor?: string;
}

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

function getAudit(
  path = "/api/audit-logs",
  cookie?: string,
): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, {
    headers: cookie === undefined ? {} : { cookie },
  });
}

async function meOf(cookie: string): Promise<{ tenantId: string; userId: string }> {
  const res = await SELF.fetch("https://example.com/api/auth/me", {
    headers: { cookie },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    user: { id: string };
    tenant: { id: string };
  };
  return { tenantId: body.tenant.id, userId: body.user.id };
}

/**
 * Insert a second tenant's user/membership and mint a session directly.
 * Setup already consumed the bootstrap sentinel, so this is the only way to
 * create additional tenants in tests.
 */
async function createTenant(
  email: string,
  role: MembershipRole = "tenant_admin",
): Promise<{ tenantId: string; userId: string; cookie: string }> {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "B 的团队" });
  await db.insert(users).values({
    id: userId,
    email,
    name: email.split("@")[0]!,
    passwordHash: "unused",
    status: "active",
  });
  await db.insert(memberships).values({
    id: crypto.randomUUID(),
    userId,
    tenantId,
    role,
  });
  const token = await createSession(testEnv.SESSIONS, { userId, tenantId });
  return { tenantId, userId, cookie: `${SESSION_COOKIE}=${token}` };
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

describe("audit-logs read API", () => {
  it("tenant_admin sees own tenant rows only, newest first", async () => {
    const cookie = await register();
    const { tenantId } = await meOf(cookie);

    // A real action produces a token.create audit row for tenant A.
    const created = await postJson(
      "/api/actions/token.create",
      { name: "cli" },
      { cookie },
    );
    expect(created.status).toBe(200);

    // Tenant B produces its own audit row through the same action.
    const tenantB = await createTenant("b@example.com");
    const createdB = await postJson(
      "/api/actions/token.create",
      { name: "b-cli" },
      { cookie: tenantB.cookie },
    );
    expect(createdB.status).toBe(200);

    // Deterministic extra rows pin ordering and cross-tenant leakage.
    await db.insert(auditLogs).values([
      {
        id: "a-old",
        tenantId,
        userId: null,
        action: "a.old",
        entity: "user",
        createdAt: new Date("2020-01-01T00:00:00Z"),
      },
      {
        id: "a-new",
        tenantId,
        userId: null,
        action: "a.new",
        entity: "user",
        createdAt: new Date("2020-01-02T00:00:00Z"),
      },
      {
        id: "b-secret",
        tenantId: tenantB.tenantId,
        userId: null,
        action: "b.secret",
        entity: "user",
        createdAt: new Date("2020-01-03T00:00:00Z"),
      },
    ]);

    const res = await getAudit(undefined, cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuditPage;

    // The API-generated row is the newest (created now); then a.new, a.old.
    expect(body.rows.map((row) => row.action)).toEqual([
      "token.create",
      "a.new",
      "a.old",
    ]);
    expect(body.rows.some((row) => row.action === "b.secret")).toBe(false);
    expect(body.nextCursor).toBeUndefined();
    expect(body.rows[0]!.id).toEqual(expect.any(String));
    expect(body.rows[0]!.createdAt).toEqual(expect.any(String));
    expect(body.rows[0]!.detail).toMatchObject({ input: { name: "cli" } });
  });

  it("experimenter role → 403 forbidden; anonymous → 401", async () => {
    await register();
    const experimenter = await createTenant("exp@example.com", "experimenter");

    const forbidden = await getAudit(undefined, experimenter.cookie);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "forbidden" });

    const anonymous = await getAudit();
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ error: "unauthorized" });
  });

  it("action filter narrows rows", async () => {
    const cookie = await register();
    const { tenantId } = await meOf(cookie);

    await db.insert(auditLogs).values([
      {
        id: "t1",
        tenantId,
        action: "token.create",
        entity: "api_token",
        createdAt: new Date("2024-01-01T00:00:01Z"),
      },
      {
        id: "m1",
        tenantId,
        action: "member.invite",
        entity: "user",
        createdAt: new Date("2024-01-01T00:00:02Z"),
      },
      {
        id: "t2",
        tenantId,
        action: "token.create",
        entity: "api_token",
        createdAt: new Date("2024-01-01T00:00:03Z"),
      },
    ]);

    const res = await getAudit("/api/audit-logs?action=token.create", cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuditPage;
    expect(body.rows).toHaveLength(2);
    expect(body.rows.every((row) => row.action === "token.create")).toBe(true);
    expect(body.rows.map((row) => row.id)).toEqual(["t2", "t1"]);
  });

  it("entity and from/to filters narrow rows", async () => {
    const cookie = await register();
    const { tenantId } = await meOf(cookie);

    await db.insert(auditLogs).values([
      {
        id: "early",
        tenantId,
        action: "member.invite",
        entity: "user",
        createdAt: new Date("2024-02-01T00:00:00Z"),
      },
      {
        id: "middle",
        tenantId,
        action: "token.create",
        entity: "api_token",
        createdAt: new Date("2024-02-02T00:00:00Z"),
      },
      {
        id: "late",
        tenantId,
        action: "token.revoke",
        entity: "api_token",
        createdAt: new Date("2024-02-03T00:00:00Z"),
      },
    ]);

    const entityRes = await getAudit("/api/audit-logs?entity=api_token", cookie);
    const entityBody = (await entityRes.json()) as AuditPage;
    expect(entityBody.rows.map((row) => row.id)).toEqual(["late", "middle"]);

    const rangeRes = await getAudit(
      `/api/audit-logs?from=${encodeURIComponent("2024-02-02T00:00:00Z")}&to=${encodeURIComponent(
        "2024-02-02T23:59:59Z",
      )}`,
      cookie,
    );
    const rangeBody = (await rangeRes.json()) as AuditPage;
    expect(rangeBody.rows.map((row) => row.id)).toEqual(["middle"]);
  });

  it("pages 50 rows at a time with a createdAt cursor", async () => {
    const cookie = await register();
    const { tenantId } = await meOf(cookie);

    const base = Date.UTC(2024, 0, 1) / 1000;
    const seedRows = Array.from({ length: 55 }, (_, index) => ({
      id: `row-${String(index).padStart(2, "0")}`,
      tenantId,
      action: "seed",
      entity: "test",
      createdAt: new Date((base + index) * 1000),
    }));
    // D1 caps bound parameters per statement; insert in small batches.
    for (let index = 0; index < seedRows.length; index += 10) {
      await db.insert(auditLogs).values(seedRows.slice(index, index + 10));
    }

    const first = await getAudit(undefined, cookie);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as AuditPage;
    expect(firstBody.rows).toHaveLength(50);
    expect(firstBody.rows[0]!.id).toBe("row-54");
    expect(firstBody.rows[49]!.id).toBe("row-05");
    expect(firstBody.nextCursor).toEqual(expect.any(String));

    const second = await getAudit(
      `/api/audit-logs?cursor=${encodeURIComponent(firstBody.nextCursor!)}`,
      cookie,
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as AuditPage;
    expect(secondBody.rows.map((row) => row.id)).toEqual([
      "row-04",
      "row-03",
      "row-02",
      "row-01",
      "row-00",
    ]);
    expect(secondBody.nextCursor).toBeUndefined();
  });
});
