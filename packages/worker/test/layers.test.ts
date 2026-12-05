/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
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
    password,
  });
  expect(res.status).toBe(200);
  return sessionCookieOf(res);
}

function createLayer(
  cookie: string,
  body: { name: string; description?: string },
): Promise<Response> {
  return postJson("/api/actions/layer.create", body, { cookie });
}

function listLayers(cookie: string): Promise<Response> {
  return postJson("/api/actions/layer.list", {}, { cookie });
}

async function tenantAndUser(): Promise<{ tenantId: string; userId: string }> {
  const [tenant] = await db.select({ id: tenants.id }).from(tenants);
  const [user] = await db.select({ id: users.id }).from(users);
  if (tenant === undefined || user === undefined) {
    throw new Error("register must create a tenant and user");
  }
  return { tenantId: tenant.id, userId: user.id };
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

describe("layer actions via HTTP bridge", () => {
  it("create returns a 16-hex salt; get and list expose the layer", async () => {
    const cookie = await register();

    const created = await createLayer(cookie, {
      name: "checkout",
      description: "Checkout experiments",
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as {
      id: string;
      name: string;
      salt: string;
      description: string | null;
      createdAt: string;
    };
    expect(body.id).toEqual(expect.any(String));
    expect(body.name).toBe("checkout");
    expect(body.salt).toMatch(/^[0-9a-f]{16}$/);
    expect(body.description).toBe("Checkout experiments");
    expect(body.createdAt).toEqual(expect.any(String));

    const got = await postJson("/api/actions/layer.get", { id: body.id }, { cookie });
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({
      id: body.id,
      name: "checkout",
      salt: body.salt,
      description: "Checkout experiments",
      experiments: [],
    });

    const list = (await (await listLayers(cookie)).json()) as Array<
      Record<string, unknown>
    >;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: body.id,
      name: "checkout",
      salt: body.salt,
      experiments: [],
    });
  });

  it("description is optional and stored as null", async () => {
    const cookie = await register();
    const res = await createLayer(cookie, { name: "no-description" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { description: unknown }).description).toBeNull();
  });

  it("duplicate name in the same tenant → 409 layer_name_taken", async () => {
    const cookie = await register();
    expect((await createLayer(cookie, { name: "checkout" })).status).toBe(200);

    const duplicate = await createLayer(cookie, { name: "checkout" });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ error: "layer_name_taken" });
  });

  it("list and get nest experiment ranges ordered by rangeStart", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const { id: layerId } = (await (await createLayer(cookie, { name: "checkout" })).json()) as {
      id: string;
    };

    await db.insert(experiments).values([
      {
        id: "exp-running",
        tenantId,
        layerId,
        name: "Running",
        status: "running",
        rangeStart: 0,
        rangeEnd: 3000,
        createdBy: userId,
      },
      {
        id: "exp-draft",
        tenantId,
        layerId,
        name: "Draft",
        status: "draft",
        rangeStart: 3000,
        rangeEnd: 5000,
        createdBy: userId,
      },
    ]);

    const expected = [
      { id: "exp-running", name: "Running", status: "running", rangeStart: 0, rangeEnd: 3000 },
      { id: "exp-draft", name: "Draft", status: "draft", rangeStart: 3000, rangeEnd: 5000 },
    ];

    const list = (await (await listLayers(cookie)).json()) as Array<{
      id: string;
      experiments: unknown;
    }>;
    expect(list).toHaveLength(1);
    expect(list[0]!.experiments).toEqual(expected);

    const got = (await (
      await postJson("/api/actions/layer.get", { id: layerId }, { cookie })
    ).json()) as { experiments: unknown };
    expect(got.experiments).toEqual(expected);
  });

  it("delete empty layer → 200 { ok: true }", async () => {
    const cookie = await register();
    const { id } = (await (await createLayer(cookie, { name: "checkout" })).json()) as {
      id: string;
    };

    const deleted = await postJson("/api/actions/layer.delete", { id }, { cookie });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
    expect(await (await listLayers(cookie)).json()).toEqual([]);
  });

  it("delete layer with a running experiment → 409 layer_in_use", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const { id } = (await (await createLayer(cookie, { name: "checkout" })).json()) as {
      id: string;
    };
    await db.insert(experiments).values({
      id: "exp-running",
      tenantId,
      layerId: id,
      name: "Running",
      status: "running",
      rangeStart: 0,
      rangeEnd: 3000,
      createdBy: userId,
    });

    const deleted = await postJson("/api/actions/layer.delete", { id }, { cookie });
    expect(deleted.status).toBe(409);
    expect(await deleted.json()).toEqual({ error: "layer_in_use" });
  });

  it("delete layer with an archived experiment → 409 and archived rows survive untouched", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const { id } = (await (await createLayer(cookie, { name: "checkout" })).json()) as {
      id: string;
    };
    await db.insert(experiments).values({
      id: "exp-archived",
      tenantId,
      layerId: id,
      name: "Archived",
      status: "archived",
      rangeStart: 0,
      rangeEnd: 3000,
      createdBy: userId,
    });
    await db.insert(variants).values({
      id: "variant-archived-control",
      experimentId: "exp-archived",
      key: "control",
      name: "Control",
      payload: { color: "blue" },
      subStart: 0,
      subEnd: 3000,
      isControl: true,
    });
    await db.insert(configVersions).values({
      id: "config-archived-1",
      experimentId: "exp-archived",
      version: 1,
      changeSummary: "initial",
      snapshot: { experiment: { id: "exp-archived" }, variants: [] },
    });

    const deleted = await postJson("/api/actions/layer.delete", { id }, { cookie });
    expect(deleted.status).toBe(409);
    expect(await deleted.json()).toEqual({ error: "layer_in_use" });

    // The layer and every archived child row are retained untouched.
    expect(await (await listLayers(cookie)).json()).toHaveLength(1);
    expect(
      await db.select({ id: experiments.id }).from(experiments),
    ).toEqual([{ id: "exp-archived" }]);
    expect(
      await db.select({ id: variants.id }).from(variants),
    ).toEqual([{ id: "variant-archived-control" }]);
    expect(
      await db.select({ id: configVersions.id }).from(configVersions),
    ).toEqual([{ id: "config-archived-1" }]);
  });

  it("get and delete with an unknown id in the same tenant → 404", async () => {
    const cookie = await register();
    const unknownId = crypto.randomUUID();

    const got = await postJson("/api/actions/layer.get", { id: unknownId }, { cookie });
    expect(got.status).toBe(404);
    expect(await got.json()).toEqual({ error: "not_found" });

    const deleted = await postJson(
      "/api/actions/layer.delete",
      { id: unknownId },
      { cookie },
    );
    expect(deleted.status).toBe(404);
    expect(await deleted.json()).toEqual({ error: "not_found" });
  });

  it("get and delete with a cross-tenant id → 404", async () => {
    const cookie = await register();
    const { id } = (await (await createLayer(cookie, { name: "checkout" })).json()) as {
      id: string;
    };

    // A second tenant with its own admin session.
    const bUserId = crypto.randomUUID();
    const bTenantId = crypto.randomUUID();
    await db.insert(tenants).values({ id: bTenantId, name: "Tenant B" });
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
    const bCookie = `${SESSION_COOKIE}=${bSession}`;

    const got = await postJson("/api/actions/layer.get", { id }, { cookie: bCookie });
    expect(got.status).toBe(404);
    expect(await got.json()).toEqual({ error: "not_found" });

    const deleted = await postJson(
      "/api/actions/layer.delete",
      { id },
      { cookie: bCookie },
    );
    expect(deleted.status).toBe(404);
    expect(await deleted.json()).toEqual({ error: "not_found" });

    // The layer still belongs to tenant A.
    expect(await (await listLayers(cookie)).json()).toHaveLength(1);
  });

  it("viewers may read but not write; experimenters may write", async () => {
    const cookie = await register();
    const { tenantId } = await tenantAndUser();

    const viewerId = crypto.randomUUID();
    await db.insert(users).values({
      id: viewerId,
      email: "viewer@example.com",
      name: "Viewer",
      passwordHash: "unused",
      status: "active",
    });
    await db.insert(memberships).values({
      id: crypto.randomUUID(),
      userId: viewerId,
      tenantId,
      role: "viewer",
    });
    const viewerSession = await createSession(testEnv.SESSIONS, {
      userId: viewerId,
      tenantId,
    });
    const viewerCookie = `${SESSION_COOKIE}=${viewerSession}`;

    expect((await listLayers(viewerCookie)).status).toBe(200);
    const forbidden = await createLayer(viewerCookie, { name: "viewer-layer" });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "forbidden" });

    const experimenterId = crypto.randomUUID();
    await db.insert(users).values({
      id: experimenterId,
      email: "experimenter@example.com",
      name: "Experimenter",
      passwordHash: "unused",
      status: "active",
    });
    await db.insert(memberships).values({
      id: crypto.randomUUID(),
      userId: experimenterId,
      tenantId,
      role: "experimenter",
    });
    const experimenterSession = await createSession(testEnv.SESSIONS, {
      userId: experimenterId,
      tenantId,
    });
    const experimenterCookie = `${SESSION_COOKIE}=${experimenterSession}`;

    const created = await createLayer(experimenterCookie, { name: "exp-layer" });
    expect(created.status).toBe(200);
  });
});
