/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
import { createDb } from "../src/db/client";
import {
  apiTokens,
  auditLogs,
  configVersions,
  experiments,
  layers,
  memberships,
  setupState,
  tenants,
  trustPolicies,
  users,
  variants,
} from "../src/db/schema";
import type { Env } from "../src/env";
import { SESSION_COOKIE } from "../src/middleware/auth";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";

interface CatalogEntry {
  name: string;
  trustDefault: "auto" | "confirm";
  requiresHuman: boolean;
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
    email: "trust@example.com",
    password,
  });
  expect(res.status).toBe(200);
  return sessionCookieOf(res);
}

async function makeLayer(cookie: string): Promise<string> {
  const res = await postJson("/api/actions/layer.create", { name: "trust" }, { cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

/** A logged-in tenant_admin for a tenant that registration cannot create twice. */
async function secondTenantCookie(): Promise<string> {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "Tenant B" });
  const userId = crypto.randomUUID();
  await db.insert(users).values({
    id: userId,
    email: `tenant-b-${userId}@example.com`,
    name: "B",
    passwordHash: "unused",
    status: "active",
  });
  await db.insert(memberships).values({
    id: crypto.randomUUID(),
    userId,
    tenantId,
    role: "tenant_admin",
  });
  const session = await createSession(testEnv.SESSIONS, { userId, tenantId });
  return `${SESSION_COOKIE}=${session}`;
}

/** Create an experiment and move it to running so `experiment.conclude` is legal. */
async function createRunningExperiment(
  cookie: string,
  layerId: string,
): Promise<string> {
  const created = await postJson(
    "/api/actions/experiment.create",
    {
      layer_id: layerId,
      name: "Trust test",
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
  expect(created.status).toBe(200);
  const { id } = (await created.json()) as { id: string };

  const started = await postJson("/api/actions/experiment.start", { id }, { cookie });
  expect(started.status).toBe(200);
  return id;
}

async function createToken(cookie: string): Promise<string> {
  const res = await postJson("/api/actions/token.create", { name: "agent" }, { cookie });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

function conclude(
  headers: Record<string, string>,
  id: string,
): Promise<Response> {
  return postJson(
    "/api/actions/experiment.conclude",
    { id, decision: { type: "rollback", reason: "trust test" } },
    headers,
  );
}

async function setTrust(
  cookie: string,
  action: string,
  mode: "auto" | "confirm",
): Promise<Response> {
  return postJson("/api/actions/trust.set", { action, mode }, { cookie });
}

async function catalog(cookie: string): Promise<CatalogEntry[]> {
  const res = await SELF.fetch("https://example.com/api/actions-catalog", {
    headers: { cookie },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as CatalogEntry[];
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(trustPolicies);
  await db.delete(auditLogs);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(apiTokens);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("trust enforcement in dispatch", () => {
  it("rejects a token actor on a confirm-default action with 403 trust_requires_human", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const experimentId = await createRunningExperiment(cookie, layerId);
    const token = await createToken(cookie);

    const res = await conclude({ authorization: `Bearer ${token}` }, experimentId);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "trust_requires_human" });

    // The handler must never have run: the experiment is still running.
    const detail = await postJson(
      "/api/actions/experiment.get",
      { id: experimentId },
      { cookie },
    );
    expect(detail.status).toBe(200);
    expect(((await detail.json()) as { status: string }).status).toBe("running");
  });

  it("does not affect cookie sessions: a human can still conclude", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const experimentId = await createRunningExperiment(cookie, layerId);

    const res = await conclude({ cookie }, experimentId);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("concluded");
  });

  it("lets a token proceed after the tenant overrides the action to auto", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const experimentId = await createRunningExperiment(cookie, layerId);
    const token = await createToken(cookie);

    expect((await setTrust(cookie, "experiment.conclude", "auto")).status).toBe(200);

    const res = await conclude({ authorization: `Bearer ${token}` }, experimentId);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("concluded");
  });

  it("restores 403 when the override is reset back to confirm", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const token = await createToken(cookie);

    expect((await setTrust(cookie, "experiment.conclude", "auto")).status).toBe(200);
    expect((await setTrust(cookie, "experiment.conclude", "confirm")).status).toBe(200);

    const experimentId = await createRunningExperiment(cookie, layerId);
    const res = await conclude({ authorization: `Bearer ${token}` }, experimentId);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "trust_requires_human" });
  });

  it("does not block a token actor on an auto-default action", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const token = await createToken(cookie);

    const res = await postJson(
      "/api/actions/assignment.assign",
      { layer_id: layerId, unit_ids: ["unit-1"] },
      { authorization: `Bearer ${token}` },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { assignments: unknown[] };
    expect(body.assignments).toHaveLength(1);
  });

  it("rejects a token actor changing trust policy (trust.set defaults to confirm)", async () => {
    const cookie = await register();
    const token = await createToken(cookie);

    const res = await postJson(
      "/api/actions/trust.set",
      { action: "experiment.conclude", mode: "auto" },
      { authorization: `Bearer ${token}` },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "trust_requires_human" });

    // The denied call must not have written an override.
    const entries = await catalog(cookie);
    expect(
      entries.find((entry) => entry.name === "experiment.conclude"),
    ).toMatchObject({ requiresHuman: true });
  });

  it("lets a cookie session change trust policy", async () => {
    const cookie = await register();

    const res = await setTrust(cookie, "trust.set", "auto");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("lets a token change trust policy only after a human opts trust.set into auto", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const token = await createToken(cookie);

    expect((await setTrust(cookie, "trust.set", "auto")).status).toBe(200);

    const broadened = await postJson(
      "/api/actions/trust.set",
      { action: "experiment.conclude", mode: "auto" },
      { authorization: `Bearer ${token}` },
    );
    expect(broadened.status).toBe(200);
    expect(await broadened.json()).toEqual({ ok: true });

    const experimentId = await createRunningExperiment(cookie, layerId);
    const res = await conclude({ authorization: `Bearer ${token}` }, experimentId);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("concluded");
  });
});

describe("trust metadata in the action catalog", () => {
  it("publishes trustDefault and tenant-effective requiresHuman per action", async () => {
    const cookie = await register();
    const entries = await catalog(cookie);
    const byName = new Map(entries.map((entry) => [entry.name, entry]));

    for (const name of [
      "experiment.conclude",
      "experiment.start",
      "experiment.pause",
      "experiment.resume",
      "experiment.archive",
    ]) {
      expect(byName.get(name)).toMatchObject({
        trustDefault: "confirm",
        requiresHuman: true,
      });
    }
    expect(byName.get("assignment.assign")).toMatchObject({
      trustDefault: "auto",
      requiresHuman: false,
    });
    expect(byName.get("report.refresh")).toMatchObject({
      trustDefault: "auto",
      requiresHuman: false,
    });

    // A tenant override flips requiresHuman but never the action's own default.
    expect((await setTrust(cookie, "experiment.conclude", "auto")).status).toBe(200);
    const overridden = new Map(
      (await catalog(cookie)).map((entry) => [entry.name, entry]),
    );
    expect(overridden.get("experiment.conclude")).toMatchObject({
      trustDefault: "confirm",
      requiresHuman: false,
    });
  });

  it("keeps overrides scoped to the tenant that set them", async () => {
    const cookieA = await register();
    const cookieB = await secondTenantCookie();

    expect((await setTrust(cookieB, "experiment.conclude", "auto")).status).toBe(
      200,
    );

    const tenantA = new Map(
      (await catalog(cookieA)).map((entry) => [entry.name, entry]),
    );
    const tenantB = new Map(
      (await catalog(cookieB)).map((entry) => [entry.name, entry]),
    );

    // Tenant B opted out of the confirm gate, but tenant A never did: its
    // requiresHuman stays true even though a B override exists for the action.
    expect(tenantA.get("experiment.conclude")).toMatchObject({
      trustDefault: "confirm",
      requiresHuman: true,
    });
    expect(tenantB.get("experiment.conclude")).toMatchObject({
      trustDefault: "confirm",
      requiresHuman: false,
    });
  });
});
