/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession } from "../src/auth/session";
import { createDb } from "../src/db/client";
import {
  auditLogs,
  configVersions,
  experimentLinks,
  experiments,
  layers,
  linkConfigs,
  memberships,
  setupState,
  tenants,
  users,
  variantQjData,
  variants,
} from "../src/db/schema";
import type { Env } from "../src/env";
import {
  QjClientError,
  qjClient,
  type QjMetrics,
  type QjProgress,
  type QjRound,
} from "../src/links/qj-client";
import { SESSION_COOKIE } from "../src/middleware/auth";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";

const QUERIES_CSV =
  "text,category,query_type,frequency\nred shoes,apparel,head,12\n";

function variantData() {
  return [
    {
      variant_key: "control",
      results_csv: "query,product_id,title,rank\nred shoes,p1,Red Shoe,1\n",
    },
    {
      variant_key: "treatment",
      results_csv: "query,product_id,title,rank\nred shoes,p2,Red Runner,1\n",
    },
  ];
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
  return cookie.split(";")[0]!;
}

async function register(email = "a@example.com"): Promise<string> {
  const res = await postJson("/api/auth/register", {
    name: "A",
    email,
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

async function makeLayer(cookie: string, name = "checkout"): Promise<string> {
  const res = await postJson("/api/actions/layer.create", { name }, { cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function makeExperiment(cookie: string): Promise<string> {
  const layerId = await makeLayer(cookie);
  const res = await postJson(
    "/api/actions/experiment.create",
    {
      layer_id: layerId,
      name: "Checkout test",
      traffic_share: 0.2,
      variants: [
        {
          key: "control",
          name: "Control",
          share: 0.5,
          payload: { color: "blue" },
          is_control: true,
        },
        {
          key: "treatment",
          name: "Treatment",
          share: 0.5,
          payload: { color: "red" },
          is_control: false,
        },
      ],
    },
    { cookie },
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function makeQjLink(cookie: string): Promise<string> {
  const res = await postJson(
    "/api/actions/link.create",
    {
      type: "queryjudge",
      name: "QueryJudge prod",
      endpoint: "https://qj.example.com",
    },
    { cookie },
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

function configureQj(cookie: string, body: unknown): Promise<Response> {
  return postJson("/api/actions/experiment.qj.configure", body, { cookie });
}

function configureSb(cookie: string, body: unknown): Promise<Response> {
  return postJson("/api/actions/experiment.sb.configure", body, { cookie });
}

function deleteLink(cookie: string, id: string): Promise<Response> {
  return postJson("/api/actions/link.delete", { id }, { cookie });
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(variantQjData);
  await db.delete(experimentLinks);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(linkConfigs);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
  testEnv.CREDENTIAL_KEY = "11".repeat(32);
});

afterEach(() => {
  delete testEnv.CREDENTIAL_KEY;
  vi.unstubAllGlobals();
});

describe("experiment.qj.configure", () => {
  it("saves queries and per-variant result CSVs, then re-reads them", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    const linkId = await makeQjLink(cookie);

    const saved = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: QUERIES_CSV,
      variant_data: variantData(),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ok: true });

    const [config] = await db
      .select()
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experimentId));
    expect(config?.qjEnabled).toBe(true);
    expect(config?.qjQueriesCsv).toBe(QUERIES_CSV);
    // Enabling binds the tenant's QueryJudge link so `link.delete` can see the
    // reference through the real `experiment_links.link_id` column.
    expect(config?.linkId).toBe(linkId);
    expect(config?.sbEnabled).toBe(false);

    const data = await db
      .select()
      .from(variantQjData)
      .where(eq(variantQjData.experimentId, experimentId));
    expect(
      data.map((row) => ({
        variantKey: row.variantKey,
        resultsCsv: row.resultsCsv,
      })),
    ).toEqual([
      { variantKey: "control", resultsCsv: variantData()[0]!.results_csv },
      { variantKey: "treatment", resultsCsv: variantData()[1]!.results_csv },
    ]);

    // Disabling keeps the configured CSVs for a later re-enable but releases
    // the link reference (and therefore the delete guard).
    const disabled = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: false,
    });
    expect(disabled.status).toBe(200);

    const [disabledConfig] = await db
      .select()
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experimentId));
    expect(disabledConfig?.qjEnabled).toBe(false);
    expect(disabledConfig?.qjQueriesCsv).toBe(QUERIES_CSV);
    expect(disabledConfig?.linkId).toBeNull();

    const afterDisable = await db
      .select()
      .from(variantQjData)
      .where(eq(variantQjData.experimentId, experimentId));
    expect(afterDisable).toHaveLength(2);
  });

  it("enables successfully with link_id = null when no QueryJudge link exists", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);

    // No `link.create` call: there is no QueryJudge link to bind yet.
    const res = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: QUERIES_CSV,
      variant_data: variantData(),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const [config] = await db
      .select()
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experimentId));
    expect(config?.qjEnabled).toBe(true);
    expect(config?.linkId).toBeNull();
  });

  it("binds the earliest-created QueryJudge link when several exist", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    const firstLinkId = await makeQjLink(cookie);
    const secondLinkId = await makeQjLink(cookie);

    // `created_at` has second granularity, so pin distinct values to make the
    // creation order deterministic rather than depending on same-second ids.
    await db
      .update(linkConfigs)
      .set({ createdAt: new Date("2026-01-01T00:00:00Z") })
      .where(eq(linkConfigs.id, firstLinkId));
    await db
      .update(linkConfigs)
      .set({ createdAt: new Date("2026-01-02T00:00:00Z") })
      .where(eq(linkConfigs.id, secondLinkId));

    const res = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: QUERIES_CSV,
      variant_data: variantData(),
    });
    expect(res.status).toBe(200);

    const [config] = await db
      .select()
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experimentId));
    expect(config?.linkId).toBe(firstLinkId);
  });

  it("rejects a duplicate variant_key and writes nothing", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);

    const res = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: QUERIES_CSV,
      variant_data: [variantData()[0]!, variantData()[0]!, variantData()[1]!],
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_params" });

    // Validation runs before any write, so no partial configuration lands.
    const configs = await db
      .select()
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experimentId));
    expect(configs).toHaveLength(0);
    const data = await db
      .select()
      .from(variantQjData)
      .where(eq(variantQjData.experimentId, experimentId));
    expect(data).toHaveLength(0);
  });

  it("requires queries_csv when enabled", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);

    const missing = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: true,
      variant_data: variantData(),
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "invalid_params" });

    const empty = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: "",
      variant_data: variantData(),
    });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ error: "invalid_params" });
  });

  it("requires a results row for every experiment variant when enabled", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);

    const missingAll = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: QUERIES_CSV,
    });
    expect(missingAll.status).toBe(400);
    expect(await missingAll.json()).toMatchObject({ error: "invalid_params" });

    const missingOne = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: QUERIES_CSV,
      variant_data: [variantData()[0]!],
    });
    expect(missingOne.status).toBe(400);
    expect(await missingOne.json()).toMatchObject({ error: "invalid_params" });
  });

  it("rejects a variant_key that does not belong to the experiment", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);

    const res = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: QUERIES_CSV,
      variant_data: [
        ...variantData(),
        { variant_key: "ghost", results_csv: "query\nghost\n" },
      ],
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_params" });

    // Unknown keys are rejected even while disabled.
    const disabled = await configureQj(cookie, {
      experiment_id: experimentId,
      enabled: false,
      variant_data: [{ variant_key: "ghost", results_csv: "query\nghost\n" }],
    });
    expect(disabled.status).toBe(400);
  });

  it("is tenant-scoped", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);

    const bTenantId = crypto.randomUUID();
    await db.insert(tenants).values({ id: bTenantId, name: "Tenant B" });
    const bCookie = await cookieForRole(
      bTenantId,
      "tenant_admin",
      "b-admin@example.com",
    );

    const qj = await configureQj(bCookie, {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: QUERIES_CSV,
      variant_data: variantData(),
    });
    expect(qj.status).toBe(404);

    const sb = await configureSb(bCookie, {
      experiment_id: experimentId,
      enabled: true,
    });
    expect(sb.status).toBe(404);
  });

  it("lets experimenters configure and admins too, but not viewers", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    const { tenantId } = await tenantAndUser();
    const experimenterCookie = await cookieForRole(
      tenantId,
      "experimenter",
      "experimenter@example.com",
    );
    const viewerCookie = await cookieForRole(tenantId, "viewer", "viewer@example.com");

    const qj = await configureQj(experimenterCookie, {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: QUERIES_CSV,
      variant_data: variantData(),
    });
    expect(qj.status).toBe(200);

    expect(
      (await configureSb(experimenterCookie, {
        experiment_id: experimentId,
        enabled: true,
      })).status,
    ).toBe(200);

    expect(
      (await configureQj(viewerCookie, {
        experiment_id: experimentId,
        enabled: false,
      })).status,
    ).toBe(403);
    expect(
      (await configureSb(viewerCookie, {
        experiment_id: experimentId,
        enabled: false,
      })).status,
    ).toBe(403);
  });
});

describe("experiment.sb.configure", () => {
  it("round-trips the CaseLoop flag without touching QueryJudge settings", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);

    const enabled = await configureSb(cookie, {
      experiment_id: experimentId,
      enabled: true,
    });
    expect(enabled.status).toBe(200);
    expect(await enabled.json()).toEqual({ ok: true });

    const [row] = await db
      .select()
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experimentId));
    expect(row?.sbEnabled).toBe(true);
    expect(row?.qjEnabled).toBe(false);
    expect(row?.linkId).toBeNull();

    // A QueryJudge configuration later does not clear the SB flag…
    expect(
      (await configureQj(cookie, {
        experiment_id: experimentId,
        enabled: true,
        queries_csv: QUERIES_CSV,
        variant_data: variantData(),
      })).status,
    ).toBe(200);
    // …and toggling SB off does not disable QueryJudge.
    const disabled = await configureSb(cookie, {
      experiment_id: experimentId,
      enabled: false,
    });
    expect(disabled.status).toBe(200);

    const [finalRow] = await db
      .select()
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experimentId));
    expect(finalRow?.sbEnabled).toBe(false);
    expect(finalRow?.qjEnabled).toBe(true);
  });
});

describe("link_in_use guard against the real experiment_links schema", () => {
  it("refuses to delete a link referenced by a configured experiment", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    const linkId = await makeQjLink(cookie);

    expect(
      (await configureQj(cookie, {
        experiment_id: experimentId,
        enabled: true,
        queries_csv: QUERIES_CSV,
        variant_data: variantData(),
      })).status,
    ).toBe(200);

    const blocked = await deleteLink(cookie, linkId);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({ error: "link_in_use" });

    // Disabling the configuration releases the reference, so the link becomes
    // deletable again.
    expect(
      (await configureQj(cookie, {
        experiment_id: experimentId,
        enabled: false,
      })).status,
    ).toBe(200);

    const deleted = await deleteLink(cookie, linkId);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
  });
});

describe("qjClient", () => {
  const TOKEN = "qj_live_super_secret_token";

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  it("sends Bearer-authenticated GET/POST requests and parses spike envelopes", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = qjClient("https://qj.example.com/", TOKEN);

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ round: { id: "round-1", status: "draft" } }),
    );
    const round = await client.get<QjRound>("/api/rounds/round-1");
    expect(round.round).toMatchObject({ id: "round-1", status: "draft" });

    const [getUrl, getInit] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(getUrl).toBe("https://qj.example.com/api/rounds/round-1");
    expect(getInit.method).toBe("GET");
    expect(new Headers(getInit.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ round: { id: "round-2", status: "draft" } }),
    );
    const created = await client.post<QjRound>(
      "/api/projects/demo/rounds",
      { name: "Checkout", judging: { mode: "llm_panel" } },
    );
    expect(created.round.id).toBe("round-2");

    const [postUrl, postInit] = fetchMock.mock.calls[1]! as [string, RequestInit];
    expect(postUrl).toBe("https://qj.example.com/api/projects/demo/rounds");
    expect(postInit.method).toBe("POST");
    expect(new Headers(postInit.headers).get("content-type")).toBe("application/json");
    expect(new Headers(postInit.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(postInit.body as string)).toEqual({
      name: "Checkout",
      judging: { mode: "llm_panel" },
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        status: "rating",
        total: 10,
        pending: 4,
        llm: { total: 10, pending: 4, success: 5, failed: 1 },
      }),
    );
    const progress = await client.get<QjProgress>("/api/rounds/round-1/progress");
    expect(progress).toMatchObject({
      status: "rating",
      total: 10,
      pending: 4,
      llm: { total: 10, pending: 4, success: 5, failed: 1 },
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ overall: { ndcg: { "5": 0.7, "10": 0.82, "20": 0.8 } } }),
    );
    const metrics = await client.get<QjMetrics>("/api/rounds/round-1/metrics");
    expect(metrics.overall.ndcg["10"]).toBe(0.82);
  });

  it("maps network, HTTP, and JSON failures without leaking the token", async () => {
    const client = qjClient("https://qj.example.com", TOKEN);

    const network = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", network);
    const networkError = (await client
      .get("/api/rounds/r1")
      .catch((error) => error)) as QjClientError;
    expect(networkError).toBeInstanceOf(QjClientError);
    expect(networkError).toMatchObject({ code: "network_error" });
    expect(networkError.message).not.toContain(TOKEN);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 503 })),
    );
    const httpError = (await client
      .get("/api/rounds/r1")
      .catch((error) => error)) as QjClientError;
    expect(httpError).toBeInstanceOf(QjClientError);
    expect(httpError).toMatchObject({ code: "http_error", status: 503 });
    expect(httpError.message).not.toContain(TOKEN);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("not json", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      ),
    );
    const invalidJson = (await client
      .get("/api/rounds/r1")
      .catch((error) => error)) as QjClientError;
    expect(invalidJson).toBeInstanceOf(QjClientError);
    expect(invalidJson).toMatchObject({ code: "invalid_json" });
    expect(invalidJson.message).not.toContain(TOKEN);
  });
});
