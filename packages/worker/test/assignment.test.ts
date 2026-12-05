/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
import { bucketFor } from "../src/bucketing/hash";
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

interface VariantBody {
  key: string;
  name: string;
  payload: unknown;
  subStart: number;
  subEnd: number;
  isControl: boolean;
}

interface ExperimentBody {
  id: string;
  rangeStart: number;
  rangeEnd: number;
  configVersion: number;
}

interface AssignItem {
  unit_id: string;
  bucket: number;
  experiment_id: string | null;
  experiment_name: string | null;
  config_version: number | null;
  variant_key: string | null;
  payload: unknown | null;
  is_control: boolean | null;
}

interface ConfigVariant {
  key: string;
  subStart: number;
  subEnd: number;
  payload: unknown;
  isControl: boolean;
}

interface ConfigExperiment {
  id: string;
  name: string;
  status: string;
  rangeStart: number;
  rangeEnd: number;
  unallocated: string;
  configVersion: number;
  variants: ConfigVariant[];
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

async function makeLayer(
  cookie: string,
  name = "checkout",
): Promise<{ id: string; salt: string }> {
  const res = await postJson("/api/actions/layer.create", { name }, { cookie });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id: string; salt: string };
  return { id: body.id, salt: body.salt };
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
): Promise<ExperimentBody> {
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
  return (await res.json()) as ExperimentBody;
}

function runAction(
  cookie: string,
  name: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return postJson(`/api/actions/${name}`, body, { cookie });
}

async function startExperiment(cookie: string, id: string): Promise<void> {
  const res = await runAction(cookie, "experiment.start", { id });
  expect(res.status).toBe(200);
}

async function pauseExperiment(cookie: string, id: string): Promise<void> {
  const res = await runAction(cookie, "experiment.pause", { id });
  expect(res.status).toBe(200);
}

function assignmentConfig(
  cookie: string,
  layerId: string,
): Promise<Response> {
  return runAction(cookie, "assignment.config", { layer_id: layerId });
}

function assignmentAssign(
  cookie: string,
  layerId: string,
  unitIds: string[],
): Promise<Response> {
  return runAction(cookie, "assignment.assign", {
    layer_id: layerId,
    unit_ids: unitIds,
  });
}

async function assignBody(
  cookie: string,
  layerId: string,
  unitIds: string[],
): Promise<{ assignments: AssignItem[] }> {
  const res = await assignmentAssign(cookie, layerId, unitIds);
  expect(res.status).toBe(200);
  return (await res.json()) as { assignments: AssignItem[] };
}

async function tenantAndUser(): Promise<{ tenantId: string; userId: string }> {
  const [tenant] = await db.select({ id: tenants.id }).from(tenants);
  const [user] = await db.select({ id: users.id }).from(users);
  if (tenant === undefined || user === undefined) {
    throw new Error("register must create a tenant and user");
  }
  return { tenantId: tenant.id, userId: user.id };
}

/** Add a user with `role` to the current tenant and return its cookie. */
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

/** A fresh tenant admin session that shares no data with tenant A. */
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

/**
 * Find a unit id whose layer bucket falls in `[start, end)`, so tests can
 * assert resolution deterministically against the published hash.
 */
async function findUnitInRange(
  layerId: string,
  salt: string,
  start: number,
  end: number,
): Promise<string> {
  for (let index = 0; index < 10_000; index++) {
    const unitId = `unit-${index}`;
    const bucket = await bucketFor(unitId, layerId, salt);
    if (bucket >= start && bucket < end) return unitId;
  }
  throw new Error(`no unit maps to [${start}, ${end})`);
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

describe("assignment.config", () => {
  it("returns the salt and only running experiments with their variants", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);

    const running = await createExperiment(cookie, layer.id, {
      name: "Running",
    });
    await startExperiment(cookie, running.id);

    // A draft and a paused experiment must both be invisible to the SDK.
    await createExperiment(cookie, layer.id, { name: "Draft" });
    const paused = await createExperiment(cookie, layer.id, { name: "Paused" });
    await startExperiment(cookie, paused.id);
    await pauseExperiment(cookie, paused.id);

    const res = await assignmentConfig(cookie, layer.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      salt: string;
      experiments: ConfigExperiment[];
    };

    expect(body.salt).toBe(layer.salt);
    expect(body.experiments).toEqual([
      {
        id: running.id,
        name: "Running",
        status: "running",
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
      },
    ]);
  });

  it("returns 404 for an unknown or cross-tenant layer", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);
    const otherCookie = await otherTenantCookie();

    const unknown = await assignmentConfig(cookie, crypto.randomUUID());
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "not_found" });

    const crossTenant = await assignmentConfig(otherCookie, layer.id);
    expect(crossTenant.status).toBe(404);
    expect(await crossTenant.json()).toEqual({ error: "not_found" });
  });
});

describe("assignment.assign", () => {
  it("maps a hit to the bucketFor-derived variant and a miss to null fields", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);
    const experiment = await createExperiment(cookie, layer.id);
    await startExperiment(cookie, experiment.id);

    // 0.2 traffic over 50/50 variants: [0,1000) control, [1000,2000) treatment.
    const controlUnit = await findUnitInRange(layer.id, layer.salt, 0, 1000);
    const treatmentUnit = await findUnitInRange(layer.id, layer.salt, 1000, 2000);
    const missUnit = await findUnitInRange(layer.id, layer.salt, 4000, 10_000);

    const body = await assignBody(cookie, layer.id, [
      controlUnit,
      treatmentUnit,
      missUnit,
    ]);

    expect(body.assignments).toHaveLength(3);

    expect(body.assignments[0]).toEqual({
      unit_id: controlUnit,
      bucket: await bucketFor(controlUnit, layer.id, layer.salt),
      experiment_id: experiment.id,
      experiment_name: "Checkout test",
      config_version: 2,
      variant_key: "control",
      payload: { color: "blue" },
      is_control: true,
    });
    expect(body.assignments[1]).toEqual({
      unit_id: treatmentUnit,
      bucket: await bucketFor(treatmentUnit, layer.id, layer.salt),
      experiment_id: experiment.id,
      experiment_name: "Checkout test",
      config_version: 2,
      variant_key: "treatment",
      payload: { color: "red" },
      is_control: false,
    });
    expect(body.assignments[2]).toEqual({
      unit_id: missUnit,
      bucket: await bucketFor(missUnit, layer.id, layer.salt),
      experiment_id: null,
      experiment_name: null,
      config_version: null,
      variant_key: null,
      payload: null,
      is_control: null,
    });

    // The pinned contract: every assignment carries bucket plus config_version.
    for (const assignment of body.assignments) {
      expect(assignment.bucket).toEqual(expect.any(Number));
    }
    expect(body.assignments[0]!.config_version).toBe(2);
  });

  it("never resolves one unit into two running experiments in the same layer", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);

    // [0,2000) and [2000,4000), both running with disjoint ranges.
    const first = await createExperiment(cookie, layer.id, { name: "First" });
    const second = await createExperiment(cookie, layer.id, { name: "Second" });
    await startExperiment(cookie, first.id);
    await startExperiment(cookie, second.id);

    const units = [
      ...(await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          findUnitInRange(layer.id, layer.salt, index * 400, (index + 1) * 400),
        ),
      )),
      ...(await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          findUnitInRange(
            layer.id,
            layer.salt,
            2000 + index * 400,
            2400 + index * 400,
          ),
        ),
      )),
      ...(await Promise.all(
        Array.from({ length: 3 }, (_, index) =>
          findUnitInRange(
            layer.id,
            layer.salt,
            4000 + index * 1000,
            5000 + index * 1000,
          ),
        ),
      )),
    ];

    const body = await assignBody(cookie, layer.id, units);

    for (const assignment of body.assignments) {
      const expected =
        assignment.bucket < 2000
          ? first.id
          : assignment.bucket < 4000
            ? second.id
            : null;
      // The single experiment field proves a bucket never hits both ranges.
      expect(assignment.experiment_id).toBe(expected);
    }
  });

  it("gives the same unit independent identities in different layers", async () => {
    const cookie = await register();
    const layerA = await makeLayer(cookie, "layer-a");
    const layerB = await makeLayer(cookie, "layer-b");

    // Both experiments only cover [0,2000).
    const experimentA = await createExperiment(cookie, layerA.id, {
      name: "A",
    });
    const experimentB = await createExperiment(cookie, layerB.id, {
      name: "B",
    });
    await startExperiment(cookie, experimentA.id);
    await startExperiment(cookie, experimentB.id);

    // Find a unit that is inside A's range but outside B's range.
    let unitId = "";
    for (let index = 0; index < 10_000; index++) {
      const candidate = `unit-${index}`;
      const bucketA = await bucketFor(candidate, layerA.id, layerA.salt);
      const bucketB = await bucketFor(candidate, layerB.id, layerB.salt);
      if (bucketA < 2000 && bucketB >= 4000) {
        unitId = candidate;
        break;
      }
    }
    expect(unitId).not.toBe("");

    const bodyA = await assignBody(cookie, layerA.id, [unitId]);
    const bodyB = await assignBody(cookie, layerB.id, [unitId]);

    expect(bodyA.assignments[0]).toMatchObject({
      unit_id: unitId,
      bucket: await bucketFor(unitId, layerA.id, layerA.salt),
      experiment_id: experimentA.id,
    });
    expect(bodyB.assignments[0]).toMatchObject({
      unit_id: unitId,
      bucket: await bucketFor(unitId, layerB.id, layerB.salt),
      experiment_id: null,
    });
    expect(bodyA.assignments[0]!.bucket).not.toBe(bodyB.assignments[0]!.bucket);
  });

  it("drops a paused experiment out of assignment", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);
    const experiment = await createExperiment(cookie, layer.id);
    await startExperiment(cookie, experiment.id);
    const unitId = await findUnitInRange(layer.id, layer.salt, 0, 2000);

    expect(
      (await assignBody(cookie, layer.id, [unitId])).assignments[0]!
        .experiment_id,
    ).toBe(experiment.id);

    await pauseExperiment(cookie, experiment.id);

    const body = await assignBody(cookie, layer.id, [unitId]);
    expect(body.assignments[0]).toEqual({
      unit_id: unitId,
      bucket: await bucketFor(unitId, layer.id, layer.salt),
      experiment_id: null,
      experiment_name: null,
      config_version: null,
      variant_key: null,
      payload: null,
      is_control: null,
    });
  });

  it("writes a summary audit row with detail=null", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);
    const experiment = await createExperiment(cookie, layer.id);
    await startExperiment(cookie, experiment.id);
    const unitId = await findUnitInRange(layer.id, layer.salt, 0, 2000);

    await assignBody(cookie, layer.id, [unitId]);

    const rows = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "assignment.assign"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "assignment.assign",
      entity: "assignment",
      entityId: null,
      detail: null,
    });
  });

  it("accepts 500 units and rejects an empty or oversized batch with 400", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);

    const units = Array.from({ length: 500 }, (_, index) => `unit-${index}`);
    const ok = await assignmentAssign(cookie, layer.id, units);
    expect(ok.status).toBe(200);
    expect(
      ((await ok.json()) as { assignments: AssignItem[] }).assignments,
    ).toHaveLength(500);

    const tooMany = await assignmentAssign(
      cookie,
      layer.id,
      Array.from({ length: 501 }, (_, index) => `unit-${index}`),
    );
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toMatchObject({ error: "invalid_params" });

    const empty = await assignmentAssign(cookie, layer.id, []);
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ error: "invalid_params" });
  });

  it("uses the control fallback for unallocated=control but nulls the variant for none", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);

    // Experiment 1: unallocated=control over [0,2000).
    const control = await createExperiment(cookie, layer.id, {
      name: "Control gap",
    });
    await startExperiment(cookie, control.id);
    // Carve [1500,2000) out of treatment so the bucket is unallocated.
    await db
      .update(variants)
      .set({ subEnd: 1500 })
      .where(
        and(
          eq(variants.experimentId, control.id),
          eq(variants.key, "treatment"),
        ),
      );
    const controlUnit = await findUnitInRange(
      layer.id,
      layer.salt,
      1500,
      2000,
    );

    const controlAssignment = (
      await assignBody(cookie, layer.id, [controlUnit])
    ).assignments[0]!;
    expect(controlAssignment).toMatchObject({
      unit_id: controlUnit,
      experiment_id: control.id,
      experiment_name: "Control gap",
      config_version: 2,
      variant_key: "control",
      payload: { color: "blue" },
      is_control: true,
    });

    // Experiment 2: unallocated=none over [2000,4000).
    const none = await createExperiment(cookie, layer.id, {
      name: "None gap",
      unallocated: "none",
    });
    await startExperiment(cookie, none.id);
    await db
      .update(variants)
      .set({ subEnd: 3500 })
      .where(
        and(eq(variants.experimentId, none.id), eq(variants.key, "treatment")),
      );
    const noneUnit = await findUnitInRange(layer.id, layer.salt, 3500, 4000);

    const noneAssignment = (await assignBody(cookie, layer.id, [noneUnit]))
      .assignments[0]!;
    expect(noneAssignment).toEqual({
      unit_id: noneUnit,
      bucket: await bucketFor(noneUnit, layer.id, layer.salt),
      experiment_id: none.id,
      experiment_name: "None gap",
      config_version: 2,
      variant_key: null,
      payload: null,
      is_control: null,
    });
  });

  it("allows viewers to assign and returns 404 for a cross-tenant layer", async () => {
    const cookie = await register();
    const layer = await makeLayer(cookie);
    const experiment = await createExperiment(cookie, layer.id);
    await startExperiment(cookie, experiment.id);
    const unitId = await findUnitInRange(layer.id, layer.salt, 0, 2000);

    const viewerCookie = await memberCookie("viewer", "viewer@example.com");
    const viewer = await assignmentAssign(viewerCookie, layer.id, [unitId]);
    expect(viewer.status).toBe(200);
    expect(
      ((await viewer.json()) as { assignments: AssignItem[] }).assignments[0]!
        .experiment_id,
    ).toBe(experiment.id);

    const otherCookie = await otherTenantCookie();
    const crossTenant = await assignmentAssign(otherCookie, layer.id, [unitId]);
    expect(crossTenant.status).toBe(404);
    expect(await crossTenant.json()).toEqual({ error: "not_found" });
  });
});
