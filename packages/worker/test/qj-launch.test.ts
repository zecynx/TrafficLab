/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession } from "../src/auth/session";
import { qjFail as qjFailAction } from "../src/actions/experiment-link";
import type { ActionContext } from "../src/actions/types";
import { createDb } from "../src/db/client";
import {
  auditLogs,
  configVersions,
  experimentLinks,
  experiments,
  layers,
  linkConfigs,
  memberships,
  qjRounds,
  setupState,
  tenants,
  users,
  variantQjData,
  variants,
} from "../src/db/schema";
import type { Env } from "../src/env";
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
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

async function makeLayer(cookie: string, name = "checkout"): Promise<string> {
  const res = await postJson("/api/actions/layer.create", { name }, { cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function makeExperiment(cookie: string): Promise<string> {
  // Unique per test: layers are unique by (tenant, name).
  const layerId = await makeLayer(cookie, `checkout-${crypto.randomUUID()}`);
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

async function makeQjLink(cookie: string, token?: string): Promise<string> {
  const res = await postJson(
    "/api/actions/link.create",
    {
      type: "queryjudge",
      name: "QueryJudge prod",
      endpoint: "https://qj.example.com",
      ...(token === undefined ? {} : { token }),
    },
    { cookie },
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function configureQj(cookie: string, experimentId: string): Promise<void> {
  const res = await postJson(
    "/api/actions/experiment.qj.configure",
    {
      experiment_id: experimentId,
      enabled: true,
      queries_csv: QUERIES_CSV,
      variant_data: variantData(),
    },
    { cookie },
  );
  expect(res.status).toBe(200);
}

async function setStatus(
  experimentId: string,
  status: "draft" | "running" | "paused",
): Promise<void> {
  await db.update(experiments).set({ status }).where(eq(experiments.id, experimentId));
}

function launch(cookie: string, experimentId: string): Promise<Response> {
  return postJson("/api/actions/link.qjLaunch", { experiment_id: experimentId }, { cookie });
}

/** Admin action context for driving a second action inside the launch window. */
async function adminContext(): Promise<ActionContext> {
  const [tenant] = await db.select({ id: tenants.id }).from(tenants);
  const [user] = await db.select({ id: users.id }).from(users);
  if (tenant === undefined || user === undefined) {
    throw new Error("register must create a tenant and user");
  }
  return {
    db,
    kv: testEnv.SESSIONS,
    eventsQueue: {} as Queue,
    actor: {
      type: "user",
      userId: user.id,
      tenantId: tenant.id,
      role: "tenant_admin",
      authMethod: "session",
    },
  };
}

interface QjStubOptions {
  queriesBody?: unknown;
  /** Sequenced queries-import responses; falls back to `queriesBody`. */
  queriesBodies?: unknown[];
  roundStatusByVariant?: Record<string, number>;
  resultsStatusByVariant?: Record<string, number>;
  resultsBodyByVariant?: Record<string, unknown>;
  /** Start-request status per variant; a set value makes that start fail. */
  startStatusByVariant?: Record<string, number>;
  /** Runs during project discovery, after the launch's active-row guard. */
  onProjects?: () => Promise<void> | void;
  /** Runs when a round is started, after the launch wrote its round id. */
  onStart?: () => Promise<void> | void;
}

/**
 * Route-modeled QueryJudge stub: project/config discovery plus the
 * create-round → import-queries → import-results → start sequence per variant.
 */
function stubQj(options: QjStubOptions = {}) {
  let queriesImportCount = 0;
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/api/projects") {
        await options.onProjects?.();
        return jsonResponse({ projects: [{ id: "proj-1", name: "Demo" }] });
      }

      if (
        method === "GET" &&
        url.pathname === "/api/projects/proj-1/llm-configs"
      ) {
        return jsonResponse({
          configs: [
            { id: "cfg-a", enabled: true },
            { id: "cfg-b", enabled: true },
            { id: "cfg-c", enabled: false },
          ],
        });
      }

      if (
        method === "POST" &&
        /^\/api\/projects\/[^/]+\/rounds$/.test(url.pathname)
      ) {
        const body = JSON.parse(init!.body as string) as { name: string };
        const variant = body.name.split(" · ")[1]!;
        const status = options.roundStatusByVariant?.[variant];
        if (status !== undefined) {
          return jsonResponse({ error: "round creation failed" }, status);
        }
        return jsonResponse({ round: { id: `round-${variant}`, status: "draft" } });
      }

      if (
        method === "POST" &&
        /^\/api\/projects\/[^/]+\/queries\/import$/.test(url.pathname)
      ) {
        const queued = options.queriesBodies?.[queriesImportCount];
        queriesImportCount += 1;
        return jsonResponse(
          queued ??
            options.queriesBody ?? { imported: 1, duplicates: 0, skipped: 0 },
        );
      }

      const resultsImport = url.pathname.match(
        /^\/api\/rounds\/([^/]+)\/import-results$/,
      );
      if (method === "POST" && resultsImport !== null) {
        const variant = resultsImport[1]!.replace(/^round-/, "");
        const status = options.resultsStatusByVariant?.[variant];
        if (status !== undefined) {
          return jsonResponse({ error: "import failed" }, status);
        }
        return jsonResponse(
          options.resultsBodyByVariant?.[variant] ?? {
            pairs_created: 1,
            queries_unmatched: 0,
          },
        );
      }

      const start = url.pathname.match(/^\/api\/rounds\/([^/]+)\/start$/);
      if (method === "POST" && start !== null) {
        await options.onStart?.();
        const variant = start[1]!.replace(/^round-/, "");
        const status = options.startStatusByVariant?.[variant];
        if (status !== undefined) {
          return jsonResponse({ error: "start failed" }, status);
        }
        return jsonResponse({ round: { id: start[1], status: "rating" } });
      }

      throw new Error(`unexpected QueryJudge request: ${method} ${url.pathname}`);
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function recordedCalls(fetchMock: ReturnType<typeof stubQj>) {
  return fetchMock.mock.calls.map(([input, init]) => ({
    path: new URL(String(input)).pathname,
    method: init?.method ?? "GET",
    body:
      init?.body === undefined
        ? undefined
        : (JSON.parse(init.body as string) as unknown),
  }));
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(qjRounds);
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

describe("link.qjLaunch", () => {
  it("creates one round per variant, imports both CSVs, starts, and tracks batch 1", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    const fetchMock = stubQj();
    const res = await launch(cookie, experimentId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      batch: 1,
      rounds: [
        { variant_key: "control", round_id: "round-control", status: "rating" },
        { variant_key: "treatment", round_id: "round-treatment", status: "rating" },
      ],
    });

    const rows = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    expect(
      rows.map((row) => ({
        variantKey: row.variantKey,
        batch: row.batch,
        qjRoundId: row.qjRoundId,
        qjProjectId: row.qjProjectId,
        status: row.status,
        error: row.error,
      })),
    ).toEqual([
      {
        variantKey: "control",
        batch: 1,
        qjRoundId: "round-control",
        qjProjectId: "proj-1",
        status: "rating",
        error: null,
      },
      {
        variantKey: "treatment",
        batch: 1,
        qjRoundId: "round-treatment",
        qjProjectId: "proj-1",
        status: "rating",
        error: null,
      },
    ]);

    const calls = recordedCalls(fetchMock);
    const roundCreates = calls.filter(
      (call) => call.method === "POST" && /\/rounds$/.test(call.path),
    );
    expect(roundCreates.map((call) => call.body)).toEqual([
      {
        name: "Checkout test · control · batch 1",
        judging: { mode: "llm_panel", llm_config_ids: ["cfg-a", "cfg-b"] },
      },
      {
        name: "Checkout test · treatment · batch 1",
        judging: { mode: "llm_panel", llm_config_ids: ["cfg-a", "cfg-b"] },
      },
    ]);

    // The shared queries CSV is a project-level library import, so it is sent
    // once per launch; each variant imports its own results CSV.
    const queryImports = calls.filter((call) => call.path.endsWith("/queries/import"));
    expect(queryImports).toHaveLength(1);
    expect(queryImports[0]!.body).toEqual({ format: "csv", content: QUERIES_CSV });

    const resultsImports = calls.filter((call) => call.path.endsWith("/import-results"));
    expect(resultsImports.map((call) => call.path)).toEqual([
      "/api/rounds/round-control/import-results",
      "/api/rounds/round-treatment/import-results",
    ]);
    expect(resultsImports[0]!.body).toEqual({
      format: "csv",
      content: variantData()[0]!.results_csv,
    });
    expect(resultsImports[1]!.body).toEqual({
      format: "csv",
      content: variantData()[1]!.results_csv,
    });

    expect(calls.filter((call) => call.path.endsWith("/start"))).toHaveLength(2);
  });

  it("rejects a second launch while a round is non-terminal with 409 launch_in_progress", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    stubQj();
    expect((await launch(cookie, experimentId)).status).toBe(200);

    const repeated = await launch(cookie, experimentId);
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toEqual({ error: "launch_in_progress" });
    expect(
      await db.select().from(qjRounds).where(eq(qjRounds.experimentId, experimentId)),
    ).toHaveLength(2);
  });

  it("marks only the failing variant failed and keeps launching the rest", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    stubQj({ resultsStatusByVariant: { treatment: 500 } });
    const res = await launch(cookie, experimentId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      batch: 1,
      rounds: [
        { variant_key: "control", round_id: "round-control", status: "rating" },
        { variant_key: "treatment", round_id: "round-treatment", status: "failed" },
      ],
    });

    const rows = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    const byKey = new Map(rows.map((row) => [row.variantKey, row]));
    expect(byKey.get("control")?.status).toBe("rating");
    expect(byKey.get("control")?.error).toBeNull();
    expect(byKey.get("treatment")?.status).toBe("failed");
    expect(byKey.get("treatment")?.error).toContain("HTTP 500");
    // The failed variant keeps the round id it created; nothing is half-written.
    expect(byKey.get("treatment")?.qjRoundId).toBe("round-treatment");
  });

  it("records a failed variant row when round creation fails before a QJ round id exists", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    stubQj({ roundStatusByVariant: { control: 500 } });
    const res = await launch(cookie, experimentId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      batch: 1,
      rounds: [
        { variant_key: "control", round_id: null, status: "failed" },
        { variant_key: "treatment", round_id: "round-treatment", status: "rating" },
      ],
    });

    const rows = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    const byKey = new Map(rows.map((row) => [row.variantKey, row]));
    expect(byKey.get("control")?.status).toBe("failed");
    expect(byKey.get("control")?.qjRoundId).toBeNull();
    expect(byKey.get("control")?.error).toContain("HTTP 500");
    expect(byKey.get("treatment")?.status).toBe("rating");
  });

  it("surfaces unmatched result rows in the failed variant error summary", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    stubQj({
      resultsBodyByVariant: {
        control: { pairs_created: 1, queries_unmatched: 2 },
      },
    });
    const res = await launch(cookie, experimentId);
    expect(res.status).toBe(200);

    const rows = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    const byKey = new Map(rows.map((row) => [row.variantKey, row]));
    expect(byKey.get("control")?.status).toBe("failed");
    expect(byKey.get("control")?.error).toContain("queries_unmatched=2");
    expect(byKey.get("treatment")?.status).toBe("rating");
  });

  it("increments the batch after a terminal batch", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    stubQj();
    expect((await launch(cookie, experimentId)).status).toBe(200);
    await db
      .update(qjRounds)
      .set({ status: "done" })
      .where(eq(qjRounds.experimentId, experimentId));

    const second = await launch(cookie, experimentId);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ batch: 2 });

    const rows = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    expect(rows.filter((row) => row.batch === 2)).toHaveLength(2);
  });

  it("treats a dedupe-only queries import (imported 0, duplicates N) as success on a later batch", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    // Batch 1 imports fresh rows; batch 2 replays the real QJ response for
    // identical content: zero new rows, all deduped against the shared library.
    const fetchMock = stubQj({
      queriesBodies: [
        { imported: 2, duplicates: 0, skipped: 0 },
        { imported: 0, duplicates: 2, skipped: 0 },
      ],
    });
    expect((await launch(cookie, experimentId)).status).toBe(200);
    await db
      .update(qjRounds)
      .set({ status: "done" })
      .where(eq(qjRounds.experimentId, experimentId));

    const second = await launch(cookie, experimentId);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      batch: 2,
      rounds: [
        { variant_key: "control", round_id: "round-control", status: "rating" },
        {
          variant_key: "treatment",
          round_id: "round-treatment",
          status: "rating",
        },
      ],
    });

    const rows = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    for (const row of rows.filter((candidate) => candidate.batch === 2)) {
      expect(row.status).toBe("rating");
      expect(row.error).toBeNull();
    }

    // One shared import per launch, not one per variant.
    const queryImports = recordedCalls(fetchMock).filter((call) =>
      call.path.endsWith("/queries/import"),
    );
    expect(queryImports).toHaveLength(2);
  });

  it("surfaces invalid_rows from the results import in the failed variant summary", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    stubQj({
      resultsBodyByVariant: {
        control: { pairs_created: 3, queries_unmatched: 0, invalid_rows: 1 },
      },
    });
    const res = await launch(cookie, experimentId);
    expect(res.status).toBe(200);

    const rows = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    const byKey = new Map(rows.map((row) => [row.variantKey, row]));
    expect(byKey.get("control")?.status).toBe("failed");
    expect(byKey.get("control")?.error).toContain("invalid_rows=1");
    expect(byKey.get("treatment")?.status).toBe("rating");
  });

  it("maps a concurrent double-launch unique race to 409 launch_in_progress", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    // Simulate the other racer winning after our active-row guard read: insert
    // a matching (experiment, variant, batch) row during project discovery, so
    // our own insert hits the unique index.
    stubQj({
      onProjects: async () => {
        await db.insert(qjRounds).values({
          id: crypto.randomUUID(),
          experimentId,
          variantKey: "control",
          batch: 1,
          qjRoundId: "round-racer",
          status: "rating",
        });
      },
    });

    const res = await launch(cookie, experimentId);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "launch_in_progress" });
  });

  it("does not let a launch overwrite an operator force-fail with rating", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    // The operator force-fails the in-flight control row after the launch has
    // written its round id but before the rating write-back lands. The rating
    // predicate must leave the terminal failed row untouched.
    let forced = false;
    stubQj({
      onStart: async () => {
        if (forced) return;
        forced = true;
        await expect(
          qjFailAction.handler(await adminContext(), {
            experiment_id: experimentId,
          }),
        ).resolves.toEqual({ failed: 1 });
        const [row] = await db
          .select()
          .from(qjRounds)
          .where(eq(qjRounds.experimentId, experimentId));
        expect(row?.status).toBe("failed");
      },
    });

    const res = await launch(cookie, experimentId);
    expect(res.status).toBe(200);

    const rows = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    const byKey = new Map(rows.map((row) => [row.variantKey, row]));
    expect(byKey.get("control")).toMatchObject({
      status: "failed",
      error: "operator_force_fail",
      qjRoundId: "round-control",
    });
    // The remaining variant still launches normally.
    expect(byKey.get("treatment")?.status).toBe("rating");
  });

  it("does not let a failed launch overwrite an operator force-fail", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    // The operator force-fails the in-flight control row while it is still
    // creating; the subsequent start request fails, so the catch path runs.
    // That write-back must not replace the operator's terminal error.
    let forced = false;
    stubQj({
      startStatusByVariant: { control: 500 },
      onStart: async () => {
        if (forced) return;
        forced = true;
        await expect(
          qjFailAction.handler(await adminContext(), {
            experiment_id: experimentId,
          }),
        ).resolves.toEqual({ failed: 1 });
        const [row] = await db
          .select()
          .from(qjRounds)
          .where(eq(qjRounds.experimentId, experimentId));
        expect(row).toMatchObject({
          status: "failed",
          error: "operator_force_fail",
        });
      },
    });

    const res = await launch(cookie, experimentId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      batch: 1,
      rounds: [
        {
          variant_key: "control",
          round_id: "round-control",
          status: "failed",
        },
        { variant_key: "treatment", round_id: "round-treatment", status: "rating" },
      ],
    });

    const rows = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    const byKey = new Map(rows.map((row) => [row.variantKey, row]));
    expect(byKey.get("control")).toMatchObject({
      status: "failed",
      error: "operator_force_fail",
      qjRoundId: "round-control",
    });
    expect(byKey.get("treatment")?.status).toBe("rating");
  });

  it("rejects launches for experiments that are not running or paused", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);

    // Still draft.
    const draft = await launch(cookie, experimentId);
    expect(draft.status).toBe(409);
    expect(await draft.json()).toEqual({ error: "invalid_status" });

    // Paused experiments are launchable.
    await setStatus(experimentId, "paused");
    stubQj();
    expect((await launch(cookie, experimentId)).status).toBe(200);
  });

  it("rejects unconfigured QueryJudge integrations and missing variant data", async () => {
    const cookie = await register();

    const unconfiguredId = await makeExperiment(cookie);
    await setStatus(unconfiguredId, "running");
    const unconfigured = await launch(cookie, unconfiguredId);
    expect(unconfigured.status).toBe(409);
    expect(await unconfigured.json()).toEqual({ error: "qj_not_configured" });

    // A bound link without a stored token is not launchable either.
    const tokenlessId = await makeExperiment(cookie);
    await makeQjLink(cookie);
    await configureQj(cookie, tokenlessId);
    await setStatus(tokenlessId, "running");
    const tokenless = await launch(cookie, tokenlessId);
    expect(tokenless.status).toBe(409);
    expect(await tokenless.json()).toEqual({ error: "qj_not_configured" });

    // Every variant needs its results CSV.
    const missingDataId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, missingDataId);
    await setStatus(missingDataId, "running");
    await db
      .delete(variantQjData)
      .where(eq(variantQjData.variantKey, "treatment"));
    const missingData = await launch(cookie, missingDataId);
    expect(missingData.status).toBe(409);
    expect(await missingData.json()).toEqual({ error: "qj_not_configured" });
  });

  it("is tenant-scoped", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    const bTenantId = crypto.randomUUID();
    await db.insert(tenants).values({ id: bTenantId, name: "Tenant B" });
    const bUserId = crypto.randomUUID();
    await db.insert(users).values({
      id: bUserId,
      email: "b-admin@example.com",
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
    const session = await createSession(testEnv.SESSIONS, {
      userId: bUserId,
      tenantId: bTenantId,
    });
    const bCookie = `${SESSION_COOKIE}=${session}`;

    const res = await launch(bCookie, experimentId);
    expect(res.status).toBe(404);
  });

  it("lets experimenters launch but not viewers", async () => {
    const cookie = await register();
    const experimentId = await makeExperiment(cookie);
    await makeQjLink(cookie, "qj_live_secret");
    await configureQj(cookie, experimentId);
    await setStatus(experimentId, "running");

    const [tenant] = await db.select({ id: tenants.id }).from(tenants);
    const experimenterId = crypto.randomUUID();
    await db.insert(users).values({
      id: experimenterId,
      email: "experimenter@example.com",
      name: "experimenter",
      passwordHash: "unused",
      status: "active",
    });
    await db.insert(memberships).values({
      id: crypto.randomUUID(),
      userId: experimenterId,
      tenantId: tenant!.id,
      role: "experimenter",
    });
    const experimenterCookie = `${SESSION_COOKIE}=${await createSession(
      testEnv.SESSIONS,
      { userId: experimenterId, tenantId: tenant!.id },
    )}`;

    stubQj();
    expect((await launch(experimenterCookie, experimentId)).status).toBe(200);

    // A later launch is active-blocked regardless of role.
    const viewerId = crypto.randomUUID();
    await db.insert(users).values({
      id: viewerId,
      email: "viewer@example.com",
      name: "viewer",
      passwordHash: "unused",
      status: "active",
    });
    await db.insert(memberships).values({
      id: crypto.randomUUID(),
      userId: viewerId,
      tenantId: tenant!.id,
      role: "viewer",
    });
    const viewerCookie = `${SESSION_COOKIE}=${await createSession(
      testEnv.SESSIONS,
      { userId: viewerId, tenantId: tenant!.id },
    )}`;
    expect((await launch(viewerCookie, experimentId)).status).toBe(403);
  });
});
