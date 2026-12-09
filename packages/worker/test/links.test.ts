/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveLinkToken } from "../src/actions/link";
import { createSession } from "../src/auth/session";
import {
  CredentialKeyMissingError,
  decryptCredential,
} from "../src/crypto/credential";
import { createDb } from "../src/db/client";
import {
  auditLogs,
  experimentLinks,
  experiments,
  layers,
  linkConfigs,
  memberships,
  setupState,
  tenants,
  users,
} from "../src/db/schema";
import type { Env } from "../src/env";
import { SESSION_COOKIE } from "../src/middleware/auth";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const HEX_KEY = "11".repeat(32);
const password = "correct-horse-battery-staple";

const TOKEN = "qj_live_super_secret_token";
const ROTATED_TOKEN = "qj_live_rotated_secret_token";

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
  return cookie.split(";")[0]!;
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

async function tenantAndUser(): Promise<{ tenantId: string; userId: string }> {
  const [tenant] = await db.select({ id: tenants.id }).from(tenants);
  const [user] = await db.select({ id: users.id }).from(users);
  if (tenant === undefined || user === undefined) {
    throw new Error("register must create a tenant and user");
  }
  return { tenantId: tenant.id, userId: user.id };
}

/** Insert a member with the given role in an existing tenant and mint a session. */
async function cookieForRole(
  tenantId: string,
  role: "tenant_admin" | "experimenter" | "viewer",
  email: string,
): Promise<string> {
  const userId = crypto.randomUUID();
  await db.insert(users).values({
    id: userId,
    email,
    name: role,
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

function createLink(cookie: string, body: unknown): Promise<Response> {
  return postJson("/api/actions/link.create", body, { cookie });
}

function listLinks(cookie: string): Promise<Response> {
  return postJson("/api/actions/link.list", {}, { cookie });
}

function getLink(cookie: string, id: string): Promise<Response> {
  return postJson("/api/actions/link.get", { id }, { cookie });
}

function updateLink(cookie: string, body: unknown): Promise<Response> {
  return postJson("/api/actions/link.update", body, { cookie });
}

function deleteLink(cookie: string, id: string): Promise<Response> {
  return postJson("/api/actions/link.delete", { id }, { cookie });
}

function testLink(cookie: string, id: string): Promise<Response> {
  return postJson("/api/actions/link.test", { id }, { cookie });
}

const QJ_LINK = {
  type: "queryjudge",
  name: "QueryJudge prod",
  endpoint: "https://qj.example.com",
};

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(experimentLinks);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(linkConfigs);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
  testEnv.CREDENTIAL_KEY = HEX_KEY;
});

afterEach(() => {
  delete testEnv.CREDENTIAL_KEY;
  vi.unstubAllGlobals();
});

describe("link.create/list/get", () => {
  it("never exposes token material and reports has_token", async () => {
    const cookie = await register();

    const created = await createLink(cookie, { ...QJ_LINK, token: TOKEN });
    expect(created.status).toBe(200);
    const body = (await created.json()) as Record<string, unknown>;
    expect(body).toEqual({
      id: expect.any(String),
      type: "queryjudge",
      name: "QueryJudge prod",
      endpoint: "https://qj.example.com",
      has_token: true,
    });
    expect(body).not.toHaveProperty("token");
    expect(body).not.toHaveProperty("token_ciphertext");
    expect(body).not.toHaveProperty("tokenCiphertext");
    expect(JSON.stringify(body)).not.toContain(TOKEN);

    // The token is stored as ciphertext, decryptable in memory only.
    const [row] = await db
      .select()
      .from(linkConfigs)
      .where(eq(linkConfigs.id, body.id as string));
    expect(row?.tokenCiphertext).toMatch(/^enc:v1:/);
    expect(row?.tokenCiphertext).not.toContain(TOKEN);
    expect(await decryptCredential(HEX_KEY, row!.tokenCiphertext!)).toBe(TOKEN);

    const noToken = await createLink(cookie, {
      type: "caseloop",
      name: "CaseLoop",
      endpoint: "https://case.example.com",
    });
    expect(noToken.status).toBe(200);
    const noTokenBody = (await noToken.json()) as Record<string, unknown>;
    expect(noTokenBody).toEqual({
      id: expect.any(String),
      type: "caseloop",
      name: "CaseLoop",
      endpoint: "https://case.example.com",
      has_token: false,
    });
    expect(noTokenBody).not.toHaveProperty("token");

    const list = (await (await listLinks(cookie)).json()) as Array<
      Record<string, unknown>
    >;
    expect(list).toHaveLength(2);
    expect(JSON.stringify(list)).not.toContain(TOKEN);
    const listed = list.find((item) => item.id === body.id);
    expect(listed).toEqual({
      id: body.id,
      type: "queryjudge",
      name: "QueryJudge prod",
      endpoint: "https://qj.example.com",
      has_token: true,
    });
    expect(listed).not.toHaveProperty("token");
    expect(listed).not.toHaveProperty("tokenCiphertext");

    const got = await getLink(cookie, body.id as string);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({
      id: body.id,
      type: "queryjudge",
      name: "QueryJudge prod",
      endpoint: "https://qj.example.com",
      has_token: true,
    });
  });

  it("fails closed with 503 only when a token is supplied and CREDENTIAL_KEY is missing", async () => {
    const cookie = await register();
    delete testEnv.CREDENTIAL_KEY;

    const withToken = await createLink(cookie, { ...QJ_LINK, token: TOKEN });
    expect(withToken.status).toBe(503);
    expect(await withToken.json()).toEqual({ error: "encryption_not_configured" });

    // Token-less links do not touch the credential key and remain writable.
    const withoutToken = await createLink(cookie, QJ_LINK);
    expect(withoutToken.status).toBe(200);
    expect(((await withoutToken.json()) as { has_token: unknown }).has_token).toBe(
      false,
    );
  });

  it("maps a malformed key to a generic 500 without echoing key material or the token", async () => {
    const cookie = await register();
    testEnv.CREDENTIAL_KEY = "not-a-valid-key";

    const res = await createLink(cookie, { ...QJ_LINK, token: TOKEN });
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "internal_server_error" });
    expect(JSON.stringify(body)).not.toContain("not-a-valid-key");
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it("validates type, name length, endpoint url, and non-empty token", async () => {    const cookie = await register();

    const invalid: unknown[] = [
      { type: "other", name: "x", endpoint: "https://qj.example.com" },
      { type: "queryjudge", name: "", endpoint: "https://qj.example.com" },
      {
        type: "queryjudge",
        name: "a".repeat(65),
        endpoint: "https://qj.example.com",
      },
      { type: "queryjudge", name: "x", endpoint: "not-a-url" },
      { ...QJ_LINK, token: "" },
    ];

    for (const body of invalid) {
      const res = await createLink(cookie, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_params" });
    }
  });
});

describe("link.update", () => {
  it("preserves the stored ciphertext when token is omitted or null and re-encrypts a new token", async () => {
    const cookie = await register();
    const { id } = (await (await createLink(cookie, { ...QJ_LINK, token: TOKEN })).json()) as {
      id: string;
    };

    const seenAuthorization: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        seenAuthorization.push(
          new Headers(init?.headers).get("authorization") ?? null,
        );
        return new Response(null, { status: 200 });
      }),
    );

    const assertUses = async (token: string) => {
      const res = await testLink(cookie, id);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, status: 200 });
      expect(seenAuthorization.at(-1)).toBe(`Bearer ${token}`);
    };

    await assertUses(TOKEN);

    // Omitted token: only the name changes.
    const renamed = await updateLink(cookie, { id, name: "Renamed" });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({ ok: true });
    await assertUses(TOKEN);

    // Explicit null also preserves (the one-way door never clears a token).
    expect((await updateLink(cookie, { id, token: null })).status).toBe(200);
    await assertUses(TOKEN);

    // A new value is re-encrypted in place.
    expect((await updateLink(cookie, { id, token: ROTATED_TOKEN })).status).toBe(200);
    await assertUses(ROTATED_TOKEN);

    const [row] = await db.select().from(linkConfigs).where(eq(linkConfigs.id, id));
    expect(row?.name).toBe("Renamed");
    expect(row?.tokenCiphertext).not.toContain(ROTATED_TOKEN);
    expect(await decryptCredential(HEX_KEY, row!.tokenCiphertext!)).toBe(
      ROTATED_TOKEN,
    );
  });

  it("fails closed when a new token is supplied without CREDENTIAL_KEY", async () => {
    const cookie = await register();
    const { id } = (await (await createLink(cookie, { ...QJ_LINK, token: TOKEN })).json()) as {
      id: string;
    };

    delete testEnv.CREDENTIAL_KEY;
    const res = await updateLink(cookie, { id, token: ROTATED_TOKEN });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "encryption_not_configured" });

    // Omitting the token still works with no key (it never touches ciphertext).
    expect((await updateLink(cookie, { id, name: "No key needed" })).status).toBe(200);
  });
});

describe("link.delete", () => {
  it("deletes an unreferenced link but refuses one referenced by an experiment link config", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const { id } = (await (await createLink(cookie, QJ_LINK)).json()) as {
      id: string;
    };

    // Exercise the guard against the real `experiment_links` table added by the
    // M5 experiment-link migration (row key + `link_id` reference column).
    const layerId = crypto.randomUUID();
    await db.insert(layers).values({
      id: layerId,
      tenantId,
      name: "guard-layer",
      salt: "0123456789abcdef",
    });
    const experimentId = crypto.randomUUID();
    await db.insert(experiments).values({
      id: experimentId,
      tenantId,
      layerId,
      name: "Guard experiment",
      rangeStart: 0,
      rangeEnd: 2000,
      createdBy: userId,
    });
    await db.insert(experimentLinks).values({
      experimentId,
      linkId: id,
      qjEnabled: true,
      qjQueriesCsv: "text\nquery\n",
    });

    const blocked = await deleteLink(cookie, id);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({ error: "link_in_use" });

    await db
      .delete(experimentLinks)
      .where(eq(experimentLinks.experimentId, experimentId));

    const deleted = await deleteLink(cookie, id);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
    expect(await (await listLinks(cookie)).json()).toEqual([]);
  });
});

describe("link.test", () => {
  it("classifies 200, 401, other HTTP statuses, and network failures without leaking the token", async () => {
    const cookie = await register();
    const { id } = (
      await (
        await createLink(cookie, { ...QJ_LINK, token: TOKEN })
      ).json()
    ) as { id: string };

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    const ok = await testLink(cookie, id);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, status: 200 });

    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("https://qj.example.com/api/auth/me");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const unauthorized = await testLink(cookie, id);
    expect(unauthorized.status).toBe(200);
    const unauthorizedBody = (await unauthorized.json()) as {
      ok: false;
      error: { code: string; message: string };
    };
    expect(unauthorizedBody.ok).toBe(false);
    expect(unauthorizedBody.error.code).toBe("unauthorized");
    expect(JSON.stringify(unauthorizedBody)).not.toContain(TOKEN);

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    const httpError = await testLink(cookie, id);
    expect(httpError.status).toBe(200);
    const httpErrorBody = (await httpError.json()) as {
      ok: false;
      error: { code: string; message: string };
    };
    expect(httpErrorBody.ok).toBe(false);
    expect(httpErrorBody.error.code).toBe("http_error");
    expect(JSON.stringify(httpErrorBody)).not.toContain(TOKEN);

    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    const network = await testLink(cookie, id);
    expect(network.status).toBe(200);
    const networkBody = (await network.json()) as {
      ok: false;
      error: { code: string; message: string };
    };
    expect(networkBody.ok).toBe(false);
    expect(networkBody.error.code).toBe("network_error");
    expect(JSON.stringify(networkBody)).not.toContain(TOKEN);
  });

  it("reports a missing token instead of calling the remote endpoint", async () => {
    const cookie = await register();
    const { id } = (await (await createLink(cookie, QJ_LINK)).json()) as {
      id: string;
    };

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await testLink(cookie, id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: false,
      error: { code: "no_token", message: expect.any(String) },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("link tenant scoping and permissions", () => {
  it("get/update/delete/test with a cross-tenant id → 404", async () => {
    const cookie = await register();
    const { id } = (await (await createLink(cookie, QJ_LINK)).json()) as {
      id: string;
    };

    const bTenantId = crypto.randomUUID();
    await db.insert(tenants).values({ id: bTenantId, name: "Tenant B" });
    const bCookie = await cookieForRole(
      bTenantId,
      "tenant_admin",
      "b-admin@example.com",
    );

    expect((await getLink(bCookie, id)).status).toBe(404);
    expect((await updateLink(bCookie, { id, name: "hijack" })).status).toBe(404);
    expect((await deleteLink(bCookie, id)).status).toBe(404);
    expect((await testLink(bCookie, id)).status).toBe(404);

    expect(await (await listLinks(bCookie)).json()).toEqual([]);
    expect(await (await listLinks(cookie)).json()).toHaveLength(1);
  });

  it("only admins write; admins and experimenters read", async () => {
    const adminCookie = await register();
    const { tenantId } = await tenantAndUser();
    const experimenterCookie = await cookieForRole(
      tenantId,
      "experimenter",
      "experimenter@example.com",
    );
    const viewerCookie = await cookieForRole(tenantId, "viewer", "viewer@example.com");

    const { id } = (await (await createLink(adminCookie, QJ_LINK)).json()) as {
      id: string;
    };

    // Experimenters may read.
    expect((await listLinks(experimenterCookie)).status).toBe(200);
    expect((await getLink(experimenterCookie, id)).status).toBe(200);

    // But not write or exercise the credential.
    expect((await createLink(experimenterCookie, QJ_LINK)).status).toBe(403);
    expect(
      (await updateLink(experimenterCookie, { id, name: "nope" })).status,
    ).toBe(403);
    expect((await deleteLink(experimenterCookie, id)).status).toBe(403);
    expect((await testLink(experimenterCookie, id)).status).toBe(403);

    // Viewers may not read link configuration at all.
    expect((await listLinks(viewerCookie)).status).toBe(403);
    expect((await getLink(viewerCookie, id)).status).toBe(403);
  });
});

describe("resolveLinkToken", () => {
  it("decrypts in memory, returns null without a token, and fails closed without a key", async () => {
    const cookie = await register();
    const { tenantId } = await tenantAndUser();
    const { id: withToken } = (
      await (await createLink(cookie, { ...QJ_LINK, token: TOKEN })).json()
    ) as { id: string };
    const { id: withoutToken } = (await (await createLink(cookie, QJ_LINK)).json()) as {
      id: string;
    };

    expect(await resolveLinkToken(db, withToken, HEX_KEY)).toBe(TOKEN);
    expect(await resolveLinkToken(db, withToken, HEX_KEY, tenantId)).toBe(TOKEN);
    // A caller that supplies the wrong tenant gets nothing rather than another
    // tenant's plaintext.
    expect(
      await resolveLinkToken(db, withToken, HEX_KEY, crypto.randomUUID()),
    ).toBeNull();
    expect(await resolveLinkToken(db, withoutToken, HEX_KEY)).toBeNull();
    expect(
      await resolveLinkToken(db, crypto.randomUUID(), HEX_KEY),
    ).toBeNull();

    delete testEnv.CREDENTIAL_KEY;
    await expect(
      resolveLinkToken(db, withToken, testEnv.CREDENTIAL_KEY ?? ""),
    ).rejects.toBeInstanceOf(CredentialKeyMissingError);
  });
});
