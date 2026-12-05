/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { and, desc, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
import {
  resolveBucket,
  type ResolvableExperiment,
  type ResolvableVariant,
} from "../src/bucketing/resolve";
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
  name?: string;
  status?: string;
  layerId?: string;
  unallocated?: string;
  decision?: unknown;
  variants?: VariantBody[];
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

function runAction(
  cookie: string,
  name: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return postJson(`/api/actions/${name}`, body, { cookie });
}

function startExperiment(cookie: string, id: string): Promise<Response> {
  return runAction(cookie, "experiment.start", { id });
}

function pauseExperiment(cookie: string, id: string): Promise<Response> {
  return runAction(cookie, "experiment.pause", { id });
}

function resumeExperiment(cookie: string, id: string): Promise<Response> {
  return runAction(cookie, "experiment.resume", { id });
}

function concludeExperiment(
  cookie: string,
  id: string,
  decision: Record<string, unknown>,
): Promise<Response> {
  return runAction(cookie, "experiment.conclude", { id, decision });
}

function archiveExperiment(cookie: string, id: string): Promise<Response> {
  return runAction(cookie, "experiment.archive", { id });
}

function getExperiment(cookie: string, id: string): Promise<Response> {
  return postJson("/api/actions/experiment.get", { id }, { cookie });
}

async function getExperimentBody(
  cookie: string,
  id: string,
): Promise<ExperimentBody> {
  const res = await getExperiment(cookie, id);
  expect(res.status).toBe(200);
  return (await res.json()) as ExperimentBody;
}

async function tenantAndUser(): Promise<{ tenantId: string; userId: string }> {
  const [tenant] = await db.select({ id: tenants.id }).from(tenants);
  const [user] = await db.select({ id: users.id }).from(users);
  if (tenant === undefined || user === undefined) {
    throw new Error("register must create a tenant and user");
  }
  return { tenantId: tenant.id, userId: user.id };
}

async function currentVersion(experimentId: string): Promise<number> {
  const [row] = await db
    .select({ version: configVersions.version })
    .from(configVersions)
    .where(eq(configVersions.experimentId, experimentId))
    .orderBy(desc(configVersions.version))
    .limit(1);
  return row?.version ?? 0;
}

/**
 * Resolve a bucket against every experiment in a layer, exactly like the
 * future assignment.config endpoint will: load rows, compute current config
 * versions, and hand the pure resolver its minimal shapes.
 */
async function resolveInLayer(layerId: string, bucket: number) {
  const experimentRows = await db
    .select()
    .from(experiments)
    .where(eq(experiments.layerId, layerId));
  const variantRows = await db.select().from(variants);

  const versions = await db
    .select({
      experimentId: configVersions.experimentId,
      version: configVersions.version,
    })
    .from(configVersions)
    .orderBy(desc(configVersions.version));
  const latestByExperiment = new Map<string, number>();
  for (const row of versions) {
    if (!latestByExperiment.has(row.experimentId)) {
      latestByExperiment.set(row.experimentId, row.version);
    }
  }

  const resolvable: ResolvableExperiment[] = experimentRows.map((row) => ({
    id: row.id,
    name: row.name,
    status: row.status,
    rangeStart: row.rangeStart,
    rangeEnd: row.rangeEnd,
    unallocated: row.unallocated,
    configVersion: latestByExperiment.get(row.id) ?? 0,
  }));

  const variantsByExperiment = new Map<string, ResolvableVariant[]>();
  for (const variant of variantRows) {
    const list = variantsByExperiment.get(variant.experimentId) ?? [];
    list.push({
      key: variant.key,
      subStart: variant.subStart,
      subEnd: variant.subEnd,
      payload: variant.payload,
      isControl: variant.isControl,
    });
    variantsByExperiment.set(variant.experimentId, list);
  }

  return resolveBucket(bucket, resolvable, variantsByExperiment);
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

describe("experiment.start", () => {
  it("moves a draft to running and records a new config version", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

    const res = await startExperiment(cookie, created.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: created.id,
      status: "running",
      configVersion: 2,
    });

    const detail = await getExperimentBody(cookie, created.id);
    expect(detail.status).toBe("running");
    expect(detail.configVersion).toBe(2);
    expect(detail.versions?.map((version) => version.version)).toEqual([2, 1]);

    const [versionRow] = await db
      .select()
      .from(configVersions)
      .where(
        and(
          eq(configVersions.experimentId, created.id),
          eq(configVersions.version, 2),
        ),
      );
    expect(versionRow!.changeSummary).toContain("running");
    expect(versionRow!.snapshot).toMatchObject({
      experiment: { id: created.id, status: "running" },
    });

    const [auditRow] = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "experiment.start"));
    expect(auditRow).toMatchObject({
      action: "experiment.start",
      entity: "experiment",
      entityId: created.id,
    });
  });

  it("rejects a draft whose variant set is not startable", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

    // Remove the only control variant. The DB partial unique index allows any
    // number of non-control variants, so this seeds the exact bad state the
    // start guard must catch.
    await db
      .update(variants)
      .set({ isControl: false })
      .where(eq(variants.experimentId, created.id));

    const res = await startExperiment(cookie, created.id);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "invalid_status" });
    expect((await getExperimentBody(cookie, created.id)).status).toBe("draft");
    expect(await currentVersion(created.id)).toBe(1);
  });

  it("rejects fewer than two variants, broken shares, and an unallocated range", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);

    const oneVariant = await createExperimentBody(cookie, layerId, { name: "One" });
    await db
      .delete(variants)
      .where(
        and(
          eq(variants.experimentId, oneVariant.id),
          eq(variants.key, "treatment"),
        ),
      );
    const oneRes = await startExperiment(cookie, oneVariant.id);
    expect(oneRes.status).toBe(409);
    expect(await oneRes.json()).toEqual({ error: "invalid_status" });

    const badShares = await createExperimentBody(cookie, layerId, { name: "Shares" });
    await db
      .update(variants)
      .set({ subEnd: 500 })
      .where(
        and(
          eq(variants.experimentId, badShares.id),
          eq(variants.key, "treatment"),
        ),
      );
    const shareRes = await startExperiment(cookie, badShares.id);
    expect(shareRes.status).toBe(409);
    expect(await shareRes.json()).toEqual({ error: "invalid_status" });

    const noRange = await createExperimentBody(cookie, layerId, { name: "No range" });
    await db
      .update(experiments)
      .set({ rangeStart: 0, rangeEnd: 0 })
      .where(eq(experiments.id, noRange.id));
    const rangeRes = await startExperiment(cookie, noRange.id);
    expect(rangeRes.status).toBe(409);
    expect(await rangeRes.json()).toEqual({ error: "invalid_status" });

    for (const id of [oneVariant.id, badShares.id, noRange.id]) {
      expect(await currentVersion(id)).toBe(1);
    }
  });

  it("returns 409 for illegal transitions from non-draft states", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

    await db
      .update(experiments)
      .set({ status: "running" })
      .where(eq(experiments.id, created.id));
    const running = await startExperiment(cookie, created.id);
    expect(running.status).toBe(409);
    expect(await running.json()).toEqual({ error: "invalid_status" });

    await db
      .update(experiments)
      .set({ status: "archived" })
      .where(eq(experiments.id, created.id));
    const archived = await startExperiment(cookie, created.id);
    expect(archived.status).toBe(409);
    expect(await archived.json()).toEqual({ error: "invalid_status" });
  });
});

describe("experiment pause/resume resolution", () => {
  it("starts participating, drops out while paused, and returns on resume", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

    // Drafts never participate.
    expect((await resolveInLayer(layerId, 0)).experiment).toBeNull();

    expect((await startExperiment(cookie, created.id)).status).toBe(200);
    expect(await resolveInLayer(layerId, 0)).toMatchObject({
      experiment: { id: created.id, name: "Checkout test", configVersion: 2 },
      variant: { key: "control", isControl: true },
    });
    expect(await resolveInLayer(layerId, 1500)).toMatchObject({
      experiment: { id: created.id },
      variant: { key: "treatment", isControl: false },
    });

    const paused = await pauseExperiment(cookie, created.id);
    expect(paused.status).toBe(200);
    expect(await paused.json()).toEqual({
      id: created.id,
      status: "paused",
      configVersion: 3,
    });
    expect((await resolveInLayer(layerId, 0)).experiment).toBeNull();

    const resumed = await resumeExperiment(cookie, created.id);
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toEqual({
      id: created.id,
      status: "running",
      configVersion: 4,
    });
    expect((await resolveInLayer(layerId, 0)).experiment?.id).toBe(created.id);

    const detail = await getExperimentBody(cookie, created.id);
    expect(detail.versions?.map((version) => version.version)).toEqual([4, 3, 2, 1]);
  });

  it("rejects pause/resume from the wrong states", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

    const pauseDraft = await pauseExperiment(cookie, created.id);
    expect(pauseDraft.status).toBe(409);
    expect(await pauseDraft.json()).toEqual({ error: "invalid_status" });

    const resumeDraft = await resumeExperiment(cookie, created.id);
    expect(resumeDraft.status).toBe(409);
    expect(await resumeDraft.json()).toEqual({ error: "invalid_status" });

    await startExperiment(cookie, created.id);
    const resumeRunning = await resumeExperiment(cookie, created.id);
    expect(resumeRunning.status).toBe(409);
    expect(await resumeRunning.json()).toEqual({ error: "invalid_status" });
    expect(await currentVersion(created.id)).toBe(2);
  });
});

describe("experiment.conclude", () => {
  it("requires a non-empty reason of at most 500 characters", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    await startExperiment(cookie, created.id);

    const missing = await concludeExperiment(cookie, created.id, {
      type: "rollback",
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "invalid_params" });

    const empty = await concludeExperiment(cookie, created.id, {
      type: "rollback",
      reason: "   ",
    });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ error: "invalid_params" });

    const tooLong = await concludeExperiment(cookie, created.id, {
      type: "rollback",
      reason: "x".repeat(501),
    });
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toMatchObject({ error: "invalid_params" });

    expect((await getExperimentBody(cookie, created.id)).status).toBe("running");
    expect(await currentVersion(created.id)).toBe(2);
  });

  it("requires an existing variant key for a rollout decision", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    await startExperiment(cookie, created.id);

    const missingKey = await concludeExperiment(cookie, created.id, {
      type: "rollout",
      reason: "ship it",
    });
    expect(missingKey.status).toBe(400);
    expect(await missingKey.json()).toMatchObject({ error: "invalid_params" });

    const unknownKey = await concludeExperiment(cookie, created.id, {
      type: "rollout",
      variant_key: "nope",
      reason: "ship it",
    });
    expect(unknownKey.status).toBe(400);
    expect(await unknownKey.json()).toMatchObject({ error: "invalid_params" });

    expect(await currentVersion(created.id)).toBe(2);
  });

  it("writes the rollout decision and concludes a running experiment", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    await startExperiment(cookie, created.id);

    const decision = {
      type: "rollout",
      variant_key: "treatment",
      reason: "metric uplift is significant",
    };
    const res = await concludeExperiment(cookie, created.id, decision);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: created.id,
      status: "concluded",
      configVersion: 3,
      decision,
    });

    const detail = await getExperimentBody(cookie, created.id);
    expect(detail).toMatchObject({ status: "concluded", decision });

    const [versionRow] = await db
      .select()
      .from(configVersions)
      .where(
        and(
          eq(configVersions.experimentId, created.id),
          eq(configVersions.version, 3),
        ),
      );
    expect(versionRow!.changeSummary).toContain("concluded");
    expect(versionRow!.snapshot).toMatchObject({
      experiment: { id: created.id, status: "concluded", decision },
    });
  });

  it("concludes a paused experiment with rollback or extend, and rejects draft/archived", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);

    const paused = await createExperimentBody(cookie, layerId, { name: "Paused" });
    await startExperiment(cookie, paused.id);
    await pauseExperiment(cookie, paused.id);

    const rollback = await concludeExperiment(cookie, paused.id, {
      type: "rollback",
      reason: "guardrail regression",
    });
    expect(rollback.status).toBe(200);
    expect(await rollback.json()).toMatchObject({
      id: paused.id,
      status: "concluded",
      configVersion: 4,
      decision: { type: "rollback", reason: "guardrail regression" },
    });

    const extended = await createExperimentBody(cookie, layerId, { name: "Extend" });
    await startExperiment(cookie, extended.id);
    const extend = await concludeExperiment(cookie, extended.id, {
      type: "extend",
      reason: "need another week",
    });
    expect(extend.status).toBe(200);
    expect(await extend.json()).toMatchObject({
      id: extended.id,
      status: "concluded",
    });

    const draft = await createExperimentBody(cookie, layerId, { name: "Draft" });
    const draftConclude = await concludeExperiment(cookie, draft.id, {
      type: "rollback",
      reason: "too early",
    });
    expect(draftConclude.status).toBe(409);
    expect(await draftConclude.json()).toEqual({ error: "invalid_status" });

    await db
      .update(experiments)
      .set({ status: "archived" })
      .where(eq(experiments.id, extended.id));
    const archivedConclude = await concludeExperiment(cookie, extended.id, {
      type: "rollback",
      reason: "too late",
    });
    expect(archivedConclude.status).toBe(409);
    expect(await archivedConclude.json()).toEqual({ error: "invalid_status" });
  });
});

describe("experiment.archive", () => {
  it("archives a concluded experiment, releases its range, and keeps history", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);

    const first = await createExperimentBody(cookie, layerId, { name: "First" });
    const second = await createExperimentBody(cookie, layerId, { name: "Second" });
    expect([first.rangeStart, first.rangeEnd]).toEqual([0, 2000]);
    expect([second.rangeStart, second.rangeEnd]).toEqual([2000, 4000]);

    await startExperiment(cookie, first.id);
    await concludeExperiment(cookie, first.id, {
      type: "rollback",
      reason: "no lift",
    });

    // A concluded experiment still holds its range: the next create lands
    // after the second experiment.
    const whileHeld = await createExperimentBody(cookie, layerId, { name: "Held" });
    expect([whileHeld.rangeStart, whileHeld.rangeEnd]).toEqual([4000, 6000]);

    const archived = await archiveExperiment(cookie, first.id);
    expect(archived.status).toBe(200);
    expect(await archived.json()).toEqual({
      id: first.id,
      status: "archived",
      configVersion: 4,
    });

    // History is retained...
    const detail = await getExperimentBody(cookie, first.id);
    expect(detail).toMatchObject({
      id: first.id,
      status: "archived",
      rangeStart: 0,
      rangeEnd: 2000,
      configVersion: 4,
    });
    expect(detail.variants).toHaveLength(2);
    expect(detail.versions?.map((version) => version.version)).toEqual([
      4, 3, 2, 1,
    ]);
    expect((await resolveInLayer(layerId, 0)).experiment).toBeNull();

    // ...and the released [0, 2000) range is reusable by a later create.
    const reused = await createExperimentBody(cookie, layerId, { name: "Reused" });
    expect([reused.rangeStart, reused.rangeEnd]).toEqual([0, 2000]);
  });

  it("only archives concluded experiments", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

    const draft = await archiveExperiment(cookie, created.id);
    expect(draft.status).toBe(409);
    expect(await draft.json()).toEqual({ error: "invalid_status" });

    await startExperiment(cookie, created.id);
    const running = await archiveExperiment(cookie, created.id);
    expect(running.status).toBe(409);
    expect(await running.json()).toEqual({ error: "invalid_status" });

    await pauseExperiment(cookie, created.id);
    const paused = await archiveExperiment(cookie, created.id);
    expect(paused.status).toBe(409);
    expect(await paused.json()).toEqual({ error: "invalid_status" });
    expect(await currentVersion(created.id)).toBe(3);
  });
});

describe("experiment status isolation", () => {
  it("returns 404 for another tenant and 403 for viewers", async () => {
    const cookie = await register();
    const { tenantId } = await tenantAndUser();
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
    const bSession = await createSession(testEnv.SESSIONS, {
      userId: bUserId,
      tenantId: bTenantId,
    });
    const bCookie = `${SESSION_COOKIE}=${bSession}`;

    const crossTenant = await startExperiment(bCookie, created.id);
    expect(crossTenant.status).toBe(404);
    expect(await crossTenant.json()).toEqual({ error: "not_found" });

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

    const forbidden = await startExperiment(viewerCookie, created.id);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "forbidden" });

    // An experimenter (not just a tenant admin) may transition an experiment.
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

    expect((await startExperiment(experimenterCookie, created.id)).status).toBe(200);
    expect((await getExperimentBody(cookie, created.id)).status).toBe("running");
  });
});
