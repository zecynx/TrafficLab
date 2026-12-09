/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createExperiment as createExperimentAction,
  deleteExperiment as deleteExperimentAction,
  updateExperiment as updateExperimentAction,
} from "../src/actions/experiment";
import type { ActionContext } from "../src/actions/types";
import { createDb, type DrizzleDb } from "../src/db/client";
import { makeActionContext } from "./support/action-base";
import {
  auditLogs,
  configVersions,
  experimentMetrics,
  experiments,
  layers,
  memberships,
  metricDefinitions,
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

function updateExperiment(
  cookie: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return postJson("/api/actions/experiment.update", body, { cookie });
}

async function tenantAndUser(): Promise<{ tenantId: string; userId: string }> {
  const [tenant] = await db.select({ id: tenants.id }).from(tenants);
  const [user] = await db.select({ id: users.id }).from(users);
  if (tenant === undefined || user === undefined) {
    throw new Error("register must create a tenant and user");
  }
  return { tenantId: tenant.id, userId: user.id };
}

async function layerVersion(layerId: string): Promise<number | undefined> {
  const [row] = await db
    .select({ version: layers.allocationVersion })
    .from(layers)
    .where(eq(layers.id, layerId));
  return row?.version;
}

function actionContext(
  database: DrizzleDb,
  tenantId: string,
  userId: string,
): ActionContext {
  return makeActionContext(database, {
    type: "user",
    userId,
    tenantId,
    role: "tenant_admin",
    authMethod: "session",
  });
}

/**
 * Wrap a database so `unitOfWork` first runs an injected mutation. This
 * reproduces the check-then-act race deterministically: something commits after
 * the action has read its inputs but before it writes.
 */
function withPreBatch(
  database: DrizzleDb,
  beforeBatch: () => Promise<void>,
): DrizzleDb {
  return new Proxy(database, {
    get(target, property) {
      if (property === "unitOfWork") {
        return async (build: Parameters<DrizzleDb["unitOfWork"]>[0]) => {
          await beforeBatch();
          return (target.unitOfWork as typeof target.unitOfWork)(build);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as DrizzleDb;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(rollups);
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

describe("layer allocation guard", () => {
  it("keeps concurrent creates in one layer non-overlapping", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);

    const responses = await Promise.all([
      createExperiment(cookie, layerId, { name: "A", traffic_share: 0.4 }),
      createExperiment(cookie, layerId, { name: "B", traffic_share: 0.4 }),
    ]);

    let successes = 0;
    for (const res of responses) {
      if (res.status === 200) {
        successes += 1;
        continue;
      }
      // A stale version is the only legitimate conflict here.
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "allocation_conflict" });
    }
    expect(successes).toBeGreaterThanOrEqual(1);

    // The invariant the guard exists to protect: committed ranges never overlap.
    const rows = await db
      .select({ start: experiments.rangeStart, end: experiments.rangeEnd })
      .from(experiments)
      .orderBy(asc(experiments.rangeStart));
    expect(rows).toHaveLength(successes);
    for (let i = 1; i < rows.length; i += 1) {
      expect(rows[i]!.start).toBeGreaterThanOrEqual(rows[i - 1]!.end);
    }
  });

  it("refuses to commit an allocation when the layer version moved after the read", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);

    // A competing create commits the range our handler is about to pick and
    // bumps the layer version after the handler's reads.
    const racingDb = withPreBatch(db, async () => {
      await db.batch([
        db.insert(experiments).values({
          id: "competitor",
          tenantId,
          layerId,
          name: "Competitor",
          status: "draft",
          rangeStart: 0,
          rangeEnd: 2000,
          createdBy: userId,
        }),
        db
          .update(layers)
          .set({ allocationVersion: sql`${layers.allocationVersion} + 1` })
          .where(eq(layers.id, layerId)),
      ]);
    });

    const ctx = actionContext(racingDb, tenantId, userId);
    await expect(
      createExperimentAction.handler(ctx, {
        layer_id: layerId,
        name: "Loser",
        traffic_share: 0.2,
        variants: defaultVariants(),
      }),
    ).rejects.toMatchObject({ status: 409, code: "allocation_conflict" });

    // Only the competitor's allocation landed; nothing overlapped it.
    const rows = await db
      .select({ start: experiments.rangeStart, end: experiments.rangeEnd })
      .from(experiments);
    expect(rows).toEqual([{ start: 0, end: 2000 }]);
    expect(await layerVersion(layerId)).toBe(1);
  });

  it("applies a structural update only while the experiment is still draft or paused", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId, {
      traffic_share: 0.2,
    });

    // The experiment starts running after the handler's status read.
    const racingDb = withPreBatch(db, async () => {
      await db
        .update(experiments)
        .set({ status: "running" })
        .where(eq(experiments.id, created.id));
    });

    const ctx = actionContext(racingDb, tenantId, userId);
    await expect(
      updateExperimentAction.handler(ctx, {
        id: created.id,
        traffic_share: 0.5,
      }),
    ).rejects.toMatchObject({ status: 409, code: "experiment_locked" });

    // The range did not move and no version was recorded for the failed write.
    const [row] = await db
      .select({
        status: experiments.status,
        rangeStart: experiments.rangeStart,
        rangeEnd: experiments.rangeEnd,
      })
      .from(experiments)
      .where(eq(experiments.id, created.id));
    expect(row).toEqual({ status: "running", rangeStart: 0, rangeEnd: 2000 });
    const versions = await db
      .select({ version: configVersions.version })
      .from(configVersions)
      .where(eq(configVersions.experimentId, created.id));
    expect(versions).toEqual([{ version: 1 }]);
  });

  it("does not resurrect a stale range when a non-structural update races a reallocation", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const stale = await createExperimentBody(cookie, layerId, {
      name: "Before",
      traffic_share: 0.2,
    });

    // A concurrent structural update moves the experiment before the rename's
    // batch lands. The rename must not write back the range it read earlier.
    const racingDb = withPreBatch(db, async () => {
      await db.batch([
        db
          .update(experiments)
          .set({ rangeStart: 4000, rangeEnd: 7000 })
          .where(eq(experiments.id, stale.id)),
        db
          .update(layers)
          .set({ allocationVersion: sql`${layers.allocationVersion} + 1` })
          .where(eq(layers.id, layerId)),
      ]);
    });

    const ctx = actionContext(racingDb, tenantId, userId);
    const result = await updateExperimentAction.handler(ctx, {
      id: stale.id,
      name: "After",
    });
    expect(result.configVersion).toBe(2);

    const [row] = await db
      .select({
        name: experiments.name,
        rangeStart: experiments.rangeStart,
        rangeEnd: experiments.rangeEnd,
      })
      .from(experiments)
      .where(eq(experiments.id, stale.id));
    expect(row).toEqual({ name: "After", rangeStart: 4000, rangeEnd: 7000 });
  });

  it("does not write stale variant sub-ranges when a variant-only update races a reallocation", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId, {
      traffic_share: 0.2,
    });

    // A concurrent structural update moves the experiment from [0, 2000) to
    // [4000, 7000), re-tiles its variants for that range, and bumps the layer
    // version after the handler has read its inputs.
    const racingDb = withPreBatch(db, async () => {
      await db.batch([
        db
          .update(experiments)
          .set({ rangeStart: 4000, rangeEnd: 7000 })
          .where(eq(experiments.id, created.id)),
        db
          .update(variants)
          .set({ subStart: 4000, subEnd: 5500 })
          .where(
            and(
              eq(variants.experimentId, created.id),
              eq(variants.key, "control"),
            ),
          ),
        db
          .update(variants)
          .set({ subStart: 5500, subEnd: 7000 })
          .where(
            and(
              eq(variants.experimentId, created.id),
              eq(variants.key, "treatment"),
            ),
          ),
        db
          .update(layers)
          .set({ allocationVersion: sql`${layers.allocationVersion} + 1` })
          .where(eq(layers.id, layerId)),
      ]);
    });

    const ctx = actionContext(racingDb, tenantId, userId);
    await expect(
      updateExperimentAction.handler(ctx, {
        id: created.id,
        variants: [
          {
            key: "control",
            name: "Control",
            share: 0.6,
            payload: {},
            is_control: true,
          },
          {
            key: "treatment",
            name: "Treatment",
            share: 0.4,
            payload: {},
            is_control: false,
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 409, code: "allocation_conflict" });

    // Whichever write won, the committed variant sub-ranges must stay inside
    // the committed experiment range — never stale [0, 2000) coordinates over
    // a [4000, 7000) range (which would leave traffic unallocated).
    const [row] = await db
      .select({ rangeStart: experiments.rangeStart, rangeEnd: experiments.rangeEnd })
      .from(experiments)
      .where(eq(experiments.id, created.id));
    expect(row).toEqual({ rangeStart: 4000, rangeEnd: 7000 });

    const variantRows = await db
      .select({
        key: variants.key,
        subStart: variants.subStart,
        subEnd: variants.subEnd,
      })
      .from(variants)
      .where(eq(variants.experimentId, created.id))
      .orderBy(asc(variants.subStart));
    expect(variantRows).toEqual([
      { key: "control", subStart: 4000, subEnd: 5500 },
      { key: "treatment", subStart: 5500, subEnd: 7000 },
    ]);
  });

  it("does not cascade a delete once the experiment left draft or archived", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

    // The experiment starts running after the handler's status read.
    const racingDb = withPreBatch(db, async () => {
      await db
        .update(experiments)
        .set({ status: "running" })
        .where(eq(experiments.id, created.id));
    });

    const ctx = actionContext(racingDb, tenantId, userId);
    await expect(
      deleteExperimentAction.handler(ctx, { id: created.id }),
    ).rejects.toMatchObject({ status: 409, code: "invalid_status" });

    // Neither the experiment nor any child row was removed.
    expect(await db.select({ id: experiments.id }).from(experiments)).toEqual([
      { id: created.id },
    ]);
    expect(await db.select({ id: variants.id }).from(variants)).toHaveLength(2);
    expect(
      await db.select({ id: configVersions.id }).from(configVersions),
    ).toHaveLength(1);
  });

  it("defaults allocation_version to 0 and increments on every allocation", async () => {
    const cookie = await register();
    const layerId = await makeLayer(cookie);
    expect(await layerVersion(layerId)).toBe(0);

    const first = await createExperimentBody(cookie, layerId, {
      traffic_share: 0.2,
    });
    expect(await layerVersion(layerId)).toBe(1);

    await createExperimentBody(cookie, layerId, { traffic_share: 0.2 });
    expect(await layerVersion(layerId)).toBe(2);

    const reallocated = await updateExperiment(cookie, {
      id: first.id,
      traffic_share: 0.3,
    });
    expect(reallocated.status).toBe(200);
    expect(await layerVersion(layerId)).toBe(3);

    // A non-structural edit allocates nothing, so the version stays put.
    const renamed = await updateExperiment(cookie, {
      id: first.id,
      name: "Renamed",
    });
    expect(renamed.status).toBe(200);
    expect(await layerVersion(layerId)).toBe(3);
  });
});
