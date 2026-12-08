/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
import vectorsJson from "../../../bucketing-vectors/v1.json";
import { createDb } from "../src/db/client";
import {
  auditLogs,
  configVersions,
  experiments,
  layers,
  memberships,
  setupState,
  tenants,
  users,
  variants,
} from "../src/db/schema";
import type { Env } from "../src/env";
import { SESSION_COOKIE } from "../src/middleware/auth";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";

interface BucketingVector {
  unitId: string;
  layerId: string;
  salt: string;
  bucket: number;
}

interface ExportVariant {
  key: string;
  subStart: number;
  subEnd: number;
  payload: unknown;
  isControl: boolean;
}

interface ExportExperiment {
  id: string;
  name: string;
  status: string;
  rangeStart: number;
  rangeEnd: number;
  unallocated: string;
  configVersion: number;
  variants: ExportVariant[];
}

interface ExportBundle {
  format: string;
  generated_at: string;
  layer: { id: string; name: string; salt: string };
  algorithm: {
    hash: string;
    separator: string;
    bucket_count: number;
    spec_version: string;
  };
  experiments: ExportExperiment[];
  test_vectors: BucketingVector[];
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
  const cookie = values.find((value) =>
    value.startsWith(`${SESSION_COOKIE}=`),
  );
  if (cookie === undefined) {
    throw new Error("response has no session cookie");
  }
  return cookie.split(";")[0];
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

async function makeLayer(
  cookie: string,
  name = "checkout",
): Promise<{ id: string; name: string; salt: string }> {
  const res = await postJson("/api/actions/layer.create", { name }, { cookie });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id: string; salt: string };
  return { id: body.id, name, salt: body.salt };
}

function defaultVariants() {
  return [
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
  ];
}

async function createExperiment(
  cookie: string,
  layerId: string,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string }> {
  const res = await postJson(
    "/api/actions/experiment.create",
    {
      layer_id: layerId,
      name: "Checkout test",
      traffic_share: 0.2,
      variants: defaultVariants(),
      ...overrides,
    },
    { cookie },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { id: string };
}

async function startExperiment(cookie: string, id: string): Promise<void> {
  const res = await postJson(
    "/api/actions/experiment.start",
    { id },
    { cookie },
  );
  expect(res.status).toBe(200);
}

function runExport(cookie: string, layerId: string): Promise<Response> {
  return postJson(
    "/api/actions/assignment.export",
    { layer_id: layerId },
    { cookie },
  );
}

async function exportBody(
  cookie: string,
  layerId: string,
): Promise<ExportBundle> {
  const res = await runExport(cookie, layerId);
  expect(res.status).toBe(200);
  return (await res.json()) as ExportBundle;
}

async function tenantAndUser(): Promise<{ tenantId: string; userId: string }> {
  const [tenant] = await db.select({ id: tenants.id }).from(tenants);
  const [user] = await db.select({ id: users.id }).from(users);
  if (tenant === undefined || user === undefined) {
    throw new Error("register must create a tenant and user");
  }
  return { tenantId: tenant.id, userId: user.id };
}

async function memberCookie(role: string, email: string): Promise<string> {
  const { tenantId } = await tenantAndUser();
  const userId = crypto.randomUUID();
  await db.insert(users).values({
    id: userId,
    email,
    name: email,
    passwordHash: "unused",
    status: "active",
  });
  await db.insert(memberships).values({
    id: crypto.randomUUID(),
    userId,
    tenantId,
    role: role as "tenant_admin" | "experimenter" | "viewer",
  });
  const session = await createSession(testEnv.SESSIONS, { userId, tenantId });
  return `${SESSION_COOKIE}=${session}`;
}

async function otherTenantCookie(): Promise<string> {
  const userId = crypto.randomUUID();
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "Tenant B" });
  await db.insert(users).values({
    id: userId,
    email: "b@example.com",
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

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("assignment.export", () => {
  it("returns a self-contained bucketing config bundle with 100 frozen vectors", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);

    const first = await createExperiment(cookie, layer.id, { name: "First" });
    const second = await createExperiment(cookie, layer.id, { name: "Second" });
    await startExperiment(cookie, first.id);
    await startExperiment(cookie, second.id);

    // A draft must not leak into the bundle: downstream splitters only need
    // the config that can actually assign traffic.
    await createExperiment(cookie, layer.id, { name: "Draft" });

    const bundle = await exportBody(cookie, layer.id);

    expect(bundle.format).toBe("trafficlab.bucketing-config/v1");
    expect(bundle.generated_at).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(bundle.generated_at))).toBe(false);
    expect(bundle.layer).toEqual({
      id: layer.id,
      name: "checkout",
      salt: layer.salt,
    });
    expect(bundle.algorithm).toEqual({
      hash: "sha256",
      separator: ":",
      bucket_count: 10_000,
      spec_version: "v1",
    });

    expect(bundle.experiments.map((item) => item.name)).toEqual([
      "First",
      "Second",
    ]);
    expect(bundle.experiments[0]).toMatchObject({
      rangeStart: 0,
      rangeEnd: 2000,
      unallocated: "control",
      configVersion: 2,
      variants: [
        {
          key: "control",
          subStart: 0,
          subEnd: 1000,
          payload: { color: "blue" },
          isControl: true,
        },
        {
          key: "treatment",
          subStart: 1000,
          subEnd: 2000,
          payload: { color: "red" },
          isControl: false,
        },
      ],
    });
    expect(bundle.experiments[1]).toMatchObject({
      rangeStart: 2000,
      rangeEnd: 4000,
    });

    expect(bundle.test_vectors).toHaveLength(100);
    expect(bundle.test_vectors).toEqual(vectorsJson as BucketingVector[]);
  });

  it("allows viewers to download the bundle", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);
    const experiment = await createExperiment(cookie, layer.id);
    await startExperiment(cookie, experiment.id);

    const viewerCookie = await memberCookie("viewer", "viewer@example.com");
    const bundle = await exportBody(viewerCookie, layer.id);

    expect(bundle.layer.id).toBe(layer.id);
    expect(bundle.experiments).toHaveLength(1);
  });

  it("returns 404 for an unknown or cross-tenant layer", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);
    const otherCookie = await otherTenantCookie();

    const unknown = await runExport(cookie, crypto.randomUUID());
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "not_found" });

    const crossTenant = await runExport(otherCookie, layer.id);
    expect(crossTenant.status).toBe(404);
    expect(await crossTenant.json()).toEqual({ error: "not_found" });
  });

  it("writes a summary audit row with detail=null", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);

    await exportBody(cookie, layer.id);

    const rows = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "assignment.export"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "assignment.export",
      entity: "assignment",
      entityId: null,
      detail: null,
    });
  });

  it("appears in the actions catalog with a layer_id input and auto trust", async () => {
    const cookie = await register();
    const res = await SELF.fetch("https://example.com/api/actions-catalog", {
      headers: { cookie },
    });
    expect(res.status).toBe(200);

    const catalog = (await res.json()) as Array<{
      name: string;
      inputSchema: {
        type?: string;
        properties?: Record<string, unknown>;
        required?: string[];
      };
      sessionOnly: boolean;
      trustDefault: string;
      requiresHuman: boolean;
    }>;
    const entry = catalog.find((item) => item.name === "assignment.export");

    expect(entry).toBeDefined();
    expect(entry?.inputSchema.type).toBe("object");
    expect(Object.keys(entry?.inputSchema.properties ?? {})).toEqual([
      "layer_id",
    ]);
    expect(entry?.inputSchema.required).toEqual(["layer_id"]);
    expect(entry?.sessionOnly).toBe(false);
    expect(entry?.trustDefault).toBe("auto");
    expect(entry?.requiresHuman).toBe(false);
  });
});
