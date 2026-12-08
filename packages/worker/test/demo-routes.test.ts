/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { createDb } from "../src/db/client";
import {
  apiTokens,
  auditLogs,
  configVersions,
  eventWebhooks,
  experimentLinks,
  experimentMetrics,
  experiments,
  layers,
  linkConfigs,
  memberships,
  metricDefinitions,
  qjRounds,
  reportSnapshots,
  rollups,
  setupState,
  tenants,
  trustPolicies,
  users,
  variantQjData,
  variants,
} from "../src/db/schema";
import { DEMO_TENANT_ID } from "../src/demo/seed";
import type { Env } from "../src/env";
import { app } from "../src/index";

const BASE = "https://example.com";
const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const DEMO_MODE_ORIGINAL = testEnv.DEMO_MODE;
const DEMO_RESET_TOKEN_ORIGINAL = testEnv.DEMO_RESET_TOKEN;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(setupState);
  await db.delete(auditLogs);
  await db.delete(reportSnapshots);
  await db.delete(rollups);
  await db.delete(qjRounds);
  await db.delete(variantQjData);
  await db.delete(experimentLinks);
  await db.delete(experimentMetrics);
  await db.delete(configVersions);
  await db.delete(eventWebhooks);
  await db.delete(linkConfigs);
  await db.delete(trustPolicies);
  await db.delete(apiTokens);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(metricDefinitions);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
});

// The tests switch demo mode on the shared binding object; restore both values
// so a demo-focused file can never leak demo behaviour into another suite.
afterEach(() => {
  if (DEMO_MODE_ORIGINAL === undefined) {
    delete testEnv.DEMO_MODE;
  } else {
    testEnv.DEMO_MODE = DEMO_MODE_ORIGINAL;
  }
  if (DEMO_RESET_TOKEN_ORIGINAL === undefined) {
    delete testEnv.DEMO_RESET_TOKEN;
  } else {
    testEnv.DEMO_RESET_TOKEN = DEMO_RESET_TOKEN_ORIGINAL;
  }
});

async function demoExperimentCount(): Promise<number> {
  return (
    await db
      .select()
      .from(experiments)
      .where(eq(experiments.tenantId, DEMO_TENANT_ID))
  ).length;
}

async function statusRequest(prefix: "api" | "v1" = "api"): Promise<Response> {
  return await app.request(`${BASE}/${prefix}/demo/status`, {}, testEnv);
}

async function resetRequest(
  token?: string,
  prefix: "api" | "v1" = "api",
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return await app.request(
    `${BASE}/${prefix}/demo/reset`,
    { method: "POST", headers },
    testEnv,
  );
}

describe("GET /demo/status", () => {
  it("reports demo:false and leaves no seeded rows when DEMO_MODE is unset", async () => {
    delete testEnv.DEMO_MODE;

    const res = await statusRequest();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ demo: false });
  });

  it("reports the reset cron when DEMO_MODE is true", async () => {
    testEnv.DEMO_MODE = "true";

    const res = await statusRequest();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      demo: true,
      resetCron: "17 3 * * *",
    });

    // Same payload under the frozen `/api` alias and the formal `/v1` prefix.
    expect(await (await statusRequest("v1")).json()).toEqual({
      demo: true,
      resetCron: "17 3 * * *",
    });
  });

  it("is public: no authorization header is required", async () => {
    testEnv.DEMO_MODE = "true";

    const res = await app.request(`${BASE}/api/demo/status`, {}, testEnv);
    expect(res.status).toBe(200);
  });
});

describe("POST /demo/reset", () => {
  it("is a 404 when DEMO_MODE is unset, even with a token configured", async () => {
    delete testEnv.DEMO_MODE;
    testEnv.DEMO_RESET_TOKEN = "secret";

    const res = await resetRequest("secret");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(await demoExperimentCount()).toBe(0);
  });

  it("is a 404 when DEMO_MODE is not exactly \"true\"", async () => {
    testEnv.DEMO_MODE = "false";
    testEnv.DEMO_RESET_TOKEN = "secret";

    const res = await resetRequest("secret");
    expect(res.status).toBe(404);
    expect(await demoExperimentCount()).toBe(0);
  });

  it("returns 503 demo_reset_not_configured when no token is configured", async () => {
    testEnv.DEMO_MODE = "true";
    delete testEnv.DEMO_RESET_TOKEN;

    const res = await resetRequest("anything");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "demo_reset_not_configured" });
    expect(await demoExperimentCount()).toBe(0);
  });

  it("rejects a missing or wrong bearer token with 401", async () => {
    testEnv.DEMO_MODE = "true";
    testEnv.DEMO_RESET_TOKEN = "secret";

    const missing = await resetRequest();
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "unauthorized" });
    expect(await demoExperimentCount()).toBe(0);

    const wrong = await resetRequest("wrong");
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "unauthorized" });
    expect(await demoExperimentCount()).toBe(0);
  });

  it("reseeds the demo tenant with the configured token", async () => {
    testEnv.DEMO_MODE = "true";
    testEnv.DEMO_RESET_TOKEN = "secret";

    const res = await resetRequest("secret");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    // The seed ran: the pinned demo scenario is present.
    expect(await demoExperimentCount()).toBe(3);
    const [tenantRow] = await db
      .select()
      .from(tenants)
      .where(eq(tenants.id, DEMO_TENANT_ID));
    expect(tenantRow).toBeDefined();
  });

  it("works under the frozen /api alias and reseeds idempotently", async () => {
    testEnv.DEMO_MODE = "true";
    testEnv.DEMO_RESET_TOKEN = "secret";

    const first = await resetRequest("secret", "v1");
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });

    const second = await resetRequest("secret", "api");
    expect(second.status).toBe(200);
    expect(await demoExperimentCount()).toBe(3);
  });
});
