/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
import { createDb } from "../src/db/client";
import {
  auditLogs,
  configVersions,
  dimensionSets,
  experimentMetrics,
  experiments,
  layers,
  memberships,
  metricDefinitions,
  rollupFacts,
  rollups,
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

interface VariantInput {
  key: string;
  name: string;
  share: number;
  payload: unknown;
  is_control: boolean;
}

interface ExperimentBody {
  id: string;
  rangeStart: number;
  rangeEnd: number;
  configVersion: number;
  name?: string;
  status?: string;
  layerId?: string;
  unallocated?: string;
  variants?: Array<{
    key: string;
    name: string;
    payload: unknown;
    subStart: number;
    subEnd: number;
    isControl: boolean;
  }>;
  versions?: Array<{ version: number; changeSummary: string; createdAt: string }>;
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

function defaultVariants(): VariantInput[] {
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

function createExperiment(
  cookie: string,
  layerId: string,
  overrides: Record<string, unknown> = {},
): Promise<Response> {
  return postJson(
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
}

async function createExperimentBody(
  cookie: string,
  layerId: string,
  overrides: Record<string, unknown> = {},
): Promise<ExperimentBody> {
  const res = await createExperiment(cookie, layerId, overrides);
  expect(res.status).toBe(200);
  return (await res.json()) as ExperimentBody;
}

function getExperiment(cookie: string, id: string): Promise<Response> {
  return postJson("/api/actions/experiment.get", { id }, { cookie });
}

function updateExperiment(
  cookie: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return postJson("/api/actions/experiment.update", body, { cookie });
}

function deleteExperiment(cookie: string, id: string): Promise<Response> {
  return postJson("/api/actions/experiment.delete", { id }, { cookie });
}

function listExperiments(
  cookie: string,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return postJson("/api/actions/experiment.list", body, { cookie });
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
  await db.delete(rollups);
  await db.delete(rollupFacts);
  await db.delete(dimensionSets);
  await db.delete(experimentMetrics);
  await db.delete(metricDefinitions);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

/**
 * Attach one metric, one rollup, and one dimensional fact to an experiment.
 * `rollup_facts` references both the experiment and the metric definition, so
 * it must be part of the delete cascade too.
 */
async function seedMetricLinkAndRollup(
  tenantId: string,
  experimentId: string,
  suffix: string,
): Promise<string> {
  const metricId = `metric-${suffix}`;
  await db.insert(metricDefinitions).values({
    id: metricId,
    tenantId,
    name: `Metric ${suffix}`,
    eventName: "purchase",
    aggregation: "rate",
    direction: "higher_better",
  });
  await db.insert(experimentMetrics).values({
    id: `link-${suffix}`,
    experimentId,
    metricId,
    isPrimary: true,
  });
  await db.insert(rollups).values({
    id: `rollup-${suffix}`,
    experimentId,
    variantKey: "control",
    metricId,
    day: "2024-01-01",
    source: "ingest",
    numerator: 3,
    denominator: 10,
  });
  await db
    .insert(dimensionSets)
    .values({
      id: "__all__",
      dimensionsJson: "{}",
      device: "__all__",
      market: "__all__",
      categoryL1: "__all__",
      intentType: "__all__",
    })
    .onConflictDoNothing();
  await db.insert(rollupFacts).values({
    id: `fact-${suffix}`,
    experimentId,
    variantKey: "control",
    metricId,
    day: "2024-01-01",
    source: "ingest",
    dimensionSetId: "__all__",
    numerator: 3,
    denominator: 10,
    eventCount: 10,
    exposureCount: 10,
    triggeredCount: 0,
  });
  return metricId;
}

describe("experiment.create", () => {
  it("allocates the lowest free range, lays out variants, and writes version 1", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);

    const created = await createExperiment(cookie, layerId, {
      traffic_share: 0.3,
      variants: [
        { key: "control", name: "Control", share: 0.5, payload: { a: 1 }, is_control: true },
        { key: "b", name: "B", share: 0.3, payload: { a: 2 }, is_control: false },
        { key: "c", name: "C", share: 0.2, payload: { a: 3 }, is_control: false },
      ],
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as ExperimentBody;
    expect(body).toEqual({
      id: expect.any(String),
      rangeStart: 0,
      rangeEnd: 3000,
      configVersion: 1,
    });

    const variantRows = await db
      .select({
        key: variants.key,
        subStart: variants.subStart,
        subEnd: variants.subEnd,
        isControl: variants.isControl,
      })
      .from(variants)
      .where(eq(variants.experimentId, body.id))
      .orderBy(variants.subStart);
    expect(variantRows).toEqual([
      { key: "control", subStart: 0, subEnd: 1500, isControl: true },
      { key: "b", subStart: 1500, subEnd: 2400, isControl: false },
      { key: "c", subStart: 2400, subEnd: 3000, isControl: false },
    ]);

    const versionRows = await db
      .select()
      .from(configVersions)
      .where(eq(configVersions.experimentId, body.id));
    expect(versionRows).toHaveLength(1);
    expect(versionRows[0]).toMatchObject({
      version: 1,
      experimentId: body.id,
    });
    expect(versionRows[0]!.changeSummary).toEqual(expect.any(String));
    expect(versionRows[0]!.changeSummary.length).toBeGreaterThan(0);
    expect(versionRows[0]!.snapshot).toMatchObject({
      experiment: { id: body.id, rangeStart: 0, rangeEnd: 3000, status: "draft" },
      variants: [
        { key: "control", subStart: 0, subEnd: 1500, isControl: true },
        { key: "b", subStart: 1500, subEnd: 2400, isControl: false },
        { key: "c", subStart: 2400, subEnd: 3000, isControl: false },
      ],
    });

    const got = await getExperiment(cookie, body.id);
    expect(got.status).toBe(200);
    const detail = (await got.json()) as ExperimentBody;
    expect(detail).toMatchObject({
      id: body.id,
      name: "Checkout test",
      layerId,
      status: "draft",
      rangeStart: 0,
      rangeEnd: 3000,
      unallocated: "control",
      configVersion: 1,
    });
    expect(detail.variants?.map((variant) => variant.key)).toEqual([
      "control",
      "b",
      "c",
    ]);
    expect(detail.versions).toEqual([
      {
        version: 1,
        changeSummary: expect.any(String),
        createdAt: expect.any(String),
      },
    ]);
  });

  it("rejects a traffic share that rounds to zero buckets", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);

    const res = await createExperiment(cookie, layerId, { traffic_share: 0.00004 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_params" });
  });

  it("rejects zero or two control variants", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);

    const twoControls = await createExperiment(cookie, layerId, {
      variants: [
        { key: "a", name: "A", share: 0.5, payload: {}, is_control: true },
        { key: "b", name: "B", share: 0.5, payload: {}, is_control: true },
      ],
    });
    expect(twoControls.status).toBe(400);
    expect(await twoControls.json()).toMatchObject({ error: "invalid_params" });

    const noControl = await createExperiment(cookie, layerId, {
      variants: [
        { key: "a", name: "A", share: 0.5, payload: {}, is_control: false },
        { key: "b", name: "B", share: 0.5, payload: {}, is_control: false },
      ],
    });
    expect(noControl.status).toBe(400);
    expect(await noControl.json()).toMatchObject({ error: "invalid_params" });
  });

  it("rejects shares that do not sum to 1 and duplicate variant keys", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);

    const badSum = await createExperiment(cookie, layerId, {
      variants: [
        { key: "a", name: "A", share: 0.4, payload: {}, is_control: true },
        { key: "b", name: "B", share: 0.4, payload: {}, is_control: false },
      ],
    });
    expect(badSum.status).toBe(400);
    expect(await badSum.json()).toMatchObject({ error: "invalid_params" });

    const duplicateKeys = await createExperiment(cookie, layerId, {
      variants: [
        { key: "same", name: "A", share: 0.5, payload: {}, is_control: true },
        { key: "same", name: "B", share: 0.5, payload: {}, is_control: false },
      ],
    });
    expect(duplicateKeys.status).toBe(400);
    expect(await duplicateKeys.json()).toMatchObject({ error: "invalid_params" });
  });

  it("returns 409 layer_full when no contiguous range remains", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);

    await createExperimentBody(cookie, layerId, { traffic_share: 0.5 });
    await createExperimentBody(cookie, layerId, { traffic_share: 0.5 });

    const full = await createExperiment(cookie, layerId, { traffic_share: 0.1 });
    expect(full.status).toBe(409);
    expect(await full.json()).toEqual({ error: "layer_full" });
  });

  it("returns 404 for a layer from another tenant", async () => {
    const cookie = await register();
    await makeLayer(cookie);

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

    const [layer] = await db.select({ id: layers.id }).from(layers);
    const res = await createExperiment(bCookie, layer!.id);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});

describe("experiment.list and experiment.get", () => {
  it("list filters by layer and exposes variants and the current config version", async () => {
    const cookie = await register();
    const layerA = await makeLayer(cookie, "checkout");
    const layerB = await makeLayer(cookie, "search");

    const a = await createExperimentBody(cookie, layerA, { name: "A" });
    const b = await createExperimentBody(cookie, layerB, { name: "B" });

    const all = (await (await listExperiments(cookie)).json()) as ExperimentBody[];
    expect(all.map((experiment) => experiment.id).sort()).toEqual([a.id, b.id].sort());
    expect(all.every((experiment) => experiment.variants?.length === 2)).toBe(true);
    expect(all.every((experiment) => experiment.configVersion === 1)).toBe(true);

    const filtered = (await (
      await listExperiments(cookie, { layer_id: layerA })
    ).json()) as ExperimentBody[];
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({
      id: a.id,
      layerId: layerA,
      configVersion: 1,
    });

    expect(
      (await (await listExperiments(cookie, { layer_id: layerA })).json()) as unknown[],
    ).toHaveLength(1);

    // A follow-up update is reflected by list's computed current version.
    const updated = await updateExperiment(cookie, { id: a.id, name: "A renamed" });
    expect(updated.status).toBe(200);
    const after = (await (
      await listExperiments(cookie, { layer_id: layerA })
    ).json()) as ExperimentBody[];
    expect(after[0]).toMatchObject({ id: a.id, name: "A renamed", configVersion: 2 });
  });

  it("get returns 404 for an unknown id in the same tenant", async () => {
    const cookie = await register();
    const res = await getExperiment(cookie, crypto.randomUUID());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});

describe("experiment.update", () => {
  it("reallocates a changed traffic share, recomputes sub-ranges, and keeps old snapshots", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);

    const a = await createExperimentBody(cookie, layerId, { name: "A", traffic_share: 0.2 });
    await createExperimentBody(cookie, layerId, { name: "B", traffic_share: 0.3 });

    const updated = await updateExperiment(cookie, {
      id: a.id,
      traffic_share: 0.5,
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({
      id: a.id,
      configVersion: 2,
      rangeStart: 5000,
      rangeEnd: 10000,
    });

    const detail = (await (await getExperiment(cookie, a.id)).json()) as ExperimentBody;
    expect(detail).toMatchObject({
      rangeStart: 5000,
      rangeEnd: 10000,
      configVersion: 2,
    });
    expect(detail.variants).toEqual([
      expect.objectContaining({ key: "control", subStart: 5000, subEnd: 7500 }),
      expect.objectContaining({ key: "treatment", subStart: 7500, subEnd: 10000 }),
    ]);
    expect(detail.versions?.map((version) => version.version)).toEqual([2, 1]);

    const oldVersion = await db
      .select()
      .from(configVersions)
      .where(
        and(
          eq(configVersions.experimentId, a.id),
          eq(configVersions.version, 1),
        ),
      );
    expect(oldVersion).toHaveLength(1);
    expect(oldVersion[0]!.snapshot).toMatchObject({
      experiment: { id: a.id, rangeStart: 0, rangeEnd: 2000 },
      variants: [
        { key: "control", subStart: 0, subEnd: 1000 },
        { key: "treatment", subStart: 1000, subEnd: 2000 },
      ],
    });

    // A non-structural edit still bumps the version without moving the range.
    const renamed = await updateExperiment(cookie, { id: a.id, name: "A renamed" });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({
      id: a.id,
      configVersion: 3,
      rangeStart: 5000,
      rangeEnd: 10000,
    });
  });

  it("updates variants (shares and unallocated mode) and records the change", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId, { traffic_share: 0.4 });

    const res = await updateExperiment(cookie, {
      id: created.id,
      unallocated: "none",
      variants: [
        { key: "control", name: "Control", share: 0.25, payload: { v: 1 }, is_control: true },
        { key: "b", name: "B", share: 0.25, payload: { v: 2 }, is_control: false },
        { key: "c", name: "C", share: 0.5, payload: { v: 3 }, is_control: false },
      ],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: created.id,
      configVersion: 2,
      rangeStart: 0,
      rangeEnd: 4000,
    });

    const detail = (await (await getExperiment(cookie, created.id)).json()) as ExperimentBody;
    expect(detail.unallocated).toBe("none");
    expect(
      detail.variants?.map((variant) => [variant.key, variant.subStart, variant.subEnd]),
    ).toEqual([
      ["control", 0, 1000],
      ["b", 1000, 2000],
      ["c", 2000, 4000],
    ]);
    expect(detail.versions?.[0]?.changeSummary).toContain("variants");
  });

  it("rejects invalid variant sets on update", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

    const twoControls = await updateExperiment(cookie, {
      id: created.id,
      variants: [
        { key: "a", name: "A", share: 0.5, payload: {}, is_control: true },
        { key: "b", name: "B", share: 0.5, payload: {}, is_control: true },
      ],
    });
    expect(twoControls.status).toBe(400);
    expect(await twoControls.json()).toMatchObject({ error: "invalid_params" });

    const badSum = await updateExperiment(cookie, {
      id: created.id,
      variants: [
        { key: "a", name: "A", share: 0.7, payload: {}, is_control: true },
        { key: "b", name: "B", share: 0.7, payload: {}, is_control: false },
      ],
    });
    expect(badSum.status).toBe(400);
    expect(await badSum.json()).toMatchObject({ error: "invalid_params" });

    // The failed attempts wrote nothing.
    const detail = (await (await getExperiment(cookie, created.id)).json()) as ExperimentBody;
    expect(detail.configVersion).toBe(1);
  });

  it("rejects structural updates to a running experiment with 409 experiment_locked", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    await db
      .update(experiments)
      .set({ status: "running" })
      .where(eq(experiments.id, created.id));

    const res = await updateExperiment(cookie, {
      id: created.id,
      traffic_share: 0.5,
      variants: [
        { key: "a", name: "A", share: 0.5, payload: {}, is_control: true },
        { key: "b", name: "B", share: 0.5, payload: {}, is_control: false },
      ],
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "experiment_locked" });

    const renamed = await updateExperiment(cookie, { id: created.id, name: "Nope" });
    expect(renamed.status).toBe(409);
    expect(await renamed.json()).toEqual({ error: "experiment_locked" });

    // Sanity: the seeded tenant/user still own the row and it was untouched.
    const [row] = await db
      .select({ tenantId: experiments.tenantId, name: experiments.name })
      .from(experiments)
      .where(eq(experiments.id, created.id));
    expect(row).toEqual({ tenantId, name: "Checkout test" });
    expect(userId).toEqual(expect.any(String));
  });

  it("returns 409 layer_full when a larger share cannot fit", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const a = await createExperimentBody(cookie, layerId, { traffic_share: 0.2 });
    await createExperimentBody(cookie, layerId, { traffic_share: 0.7 });

    const res = await updateExperiment(cookie, { id: a.id, traffic_share: 0.5 });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "layer_full" });
  });
});

describe("experiment.delete", () => {
  it("deletes a draft, releases its range, and lets a later create reuse it", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const first = await createExperimentBody(cookie, layerId, { traffic_share: 0.2 });
    expect(first.rangeStart).toBe(0);

    const deleted = await deleteExperiment(cookie, first.id);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });

    expect(
      await db.select({ id: experiments.id }).from(experiments),
    ).toEqual([]);
    expect(
      await db.select({ id: variants.id }).from(variants),
    ).toEqual([]);
    expect(
      await db.select({ id: configVersions.id }).from(configVersions),
    ).toEqual([]);

    const second = await createExperimentBody(cookie, layerId, { traffic_share: 0.2 });
    expect(second.rangeStart).toBe(0);
    expect(second.rangeEnd).toBe(2000);
  });

  it("allows deleting an archived experiment and cascades its children", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);

    await db.insert(experiments).values({
      id: "exp-archived",
      tenantId,
      layerId,
      name: "Archived",
      status: "archived",
      rangeStart: 0,
      rangeEnd: 2000,
      createdBy: userId,
    });
    await db.insert(variants).values({
      id: "variant-archived",
      experimentId: "exp-archived",
      key: "control",
      name: "Control",
      payload: { color: "blue" },
      subStart: 0,
      subEnd: 2000,
      isControl: true,
    });
    await db.insert(configVersions).values({
      id: "config-archived",
      experimentId: "exp-archived",
      version: 1,
      changeSummary: "initial",
      snapshot: { experiment: { id: "exp-archived" }, variants: [] },
    });

    const deleted = await deleteExperiment(cookie, "exp-archived");
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });

    expect(await db.select({ id: experiments.id }).from(experiments)).toEqual([]);
    expect(await db.select({ id: variants.id }).from(variants)).toEqual([]);
    expect(
      await db.select({ id: configVersions.id }).from(configVersions),
    ).toEqual([]);

    // The layer is now empty and can be deleted too.
    const layerDeleted = await postJson(
      "/api/actions/layer.delete",
      { id: layerId },
      { cookie },
    );
    expect(layerDeleted.status).toBe(200);
  });

  it("deletes a draft experiment with metric links and rollups", async () => {
    const cookie = await register();
    const { tenantId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const draft = await createExperimentBody(cookie, layerId, {
      traffic_share: 0.2,
    });
    const metricId = await seedMetricLinkAndRollup(
      tenantId,
      draft.id,
      "draft",
    );

    const deleted = await deleteExperiment(cookie, draft.id);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });

    expect(await db.select({ id: experiments.id }).from(experiments)).toEqual([]);
    expect(await db.select({ id: experimentMetrics.id }).from(experimentMetrics)).toEqual([]);
    expect(await db.select({ id: rollups.id }).from(rollups)).toEqual([]);
    // The dimensional fact references the experiment and metric, so it is
    // deleted with them; the shared dimension set survives.
    expect(await db.select({ id: rollupFacts.id }).from(rollupFacts)).toEqual([]);
    expect(await db.select({ id: dimensionSets.id }).from(dimensionSets)).toEqual([
      { id: "__all__" },
    ]);
    // The metric definition belongs to the tenant, not the experiment.
    expect(
      await db.select({ id: metricDefinitions.id }).from(metricDefinitions),
    ).toEqual([{ id: metricId }]);
  });

  it("deletes an archived experiment with metric links and rollups", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);

    await db.insert(experiments).values({
      id: "exp-archived-m3",
      tenantId,
      layerId,
      name: "Archived M3",
      status: "archived",
      rangeStart: 0,
      rangeEnd: 2000,
      createdBy: userId,
    });
    await db.insert(variants).values({
      id: "variant-archived-m3",
      experimentId: "exp-archived-m3",
      key: "control",
      name: "Control",
      payload: {},
      subStart: 0,
      subEnd: 2000,
      isControl: true,
    });
    const metricId = await seedMetricLinkAndRollup(
      tenantId,
      "exp-archived-m3",
      "archived",
    );

    const deleted = await deleteExperiment(cookie, "exp-archived-m3");
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });

    expect(await db.select({ id: experiments.id }).from(experiments)).toEqual([]);
    expect(await db.select({ id: variants.id }).from(variants)).toEqual([]);
    expect(await db.select({ id: experimentMetrics.id }).from(experimentMetrics)).toEqual([]);
    expect(await db.select({ id: rollups.id }).from(rollups)).toEqual([]);
    expect(await db.select({ id: rollupFacts.id }).from(rollupFacts)).toEqual([]);
    expect(await db.select({ id: dimensionSets.id }).from(dimensionSets)).toEqual([
      { id: "__all__" },
    ]);
    expect(
      await db.select({ id: metricDefinitions.id }).from(metricDefinitions),
    ).toEqual([{ id: metricId }]);
  });

  it("refuses to delete running, paused, or concluded experiments", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);

    for (const status of ["running", "paused", "concluded"] as const) {
      const id = `exp-${status}`;
      await db.insert(experiments).values({
        id,
        tenantId,
        layerId,
        name: status,
        status,
        rangeStart: 0,
        rangeEnd: 1000,
        createdBy: userId,
      });
      const res = await deleteExperiment(cookie, id);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "invalid_status" });
    }

    expect(await db.select({ id: experiments.id }).from(experiments)).toHaveLength(3);
  });

  it("returns 404 for an unknown id", async () => {
    const cookie = await register();
    const res = await deleteExperiment(cookie, crypto.randomUUID());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});

describe("tenant and role isolation", () => {
  it("cross-tenant get, update, and delete return 404 and leave the row intact", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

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
    const session = await createSession(testEnv.SESSIONS, {
      userId: bUserId,
      tenantId: bTenantId,
    });
    const bCookie = `${SESSION_COOKIE}=${session}`;

    const got = await getExperiment(bCookie, created.id);
    expect(got.status).toBe(404);
    expect(await got.json()).toEqual({ error: "not_found" });

    const updated = await updateExperiment(bCookie, {
      id: created.id,
      name: "Hijacked",
    });
    expect(updated.status).toBe(404);
    expect(await updated.json()).toEqual({ error: "not_found" });

    const deleted = await deleteExperiment(bCookie, created.id);
    expect(deleted.status).toBe(404);
    expect(await deleted.json()).toEqual({ error: "not_found" });

    expect(
      await db.select({ id: experiments.id, name: experiments.name }).from(experiments),
    ).toEqual([{ id: created.id, name: "Checkout test" }]);
  });

  it("viewers may read but not write; experimenters may write", async () => {
    const cookie = await register();
    const { tenantId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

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

    expect((await getExperiment(viewerCookie, created.id)).status).toBe(200);
    expect((await listExperiments(viewerCookie)).status).toBe(200);
    const forbidden = await createExperiment(viewerCookie, layerId);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "forbidden" });
    expect((await deleteExperiment(viewerCookie, created.id)).status).toBe(403);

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

    expect((await createExperiment(experimenterCookie, layerId)).status).toBe(200);
  });
});
