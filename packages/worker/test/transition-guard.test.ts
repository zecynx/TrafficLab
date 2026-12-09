/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { asc, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  archiveExperiment as archiveExperimentAction,
  concludeExperiment as concludeExperimentAction,
  pauseExperiment as pauseExperimentAction,
  resumeExperiment as resumeExperimentAction,
  startExperiment as startExperimentAction,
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

interface ConclusionDecision {
  type: "rollout" | "rollback" | "extend";
  variant_key?: string;
  reason: string;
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

async function tenantAndUser(): Promise<{ tenantId: string; userId: string }> {
  const [tenant] = await db.select({ id: tenants.id }).from(tenants);
  const [user] = await db.select({ id: users.id }).from(users);
  if (tenant === undefined || user === undefined) {
    throw new Error("register must create a tenant and user");
  }
  return { tenantId: tenant.id, userId: user.id };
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

async function statusOf(experimentId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ status: experiments.status })
    .from(experiments)
    .where(eq(experiments.id, experimentId));
  return row?.status;
}

/** Every recorded config version, oldest first. */
async function versionsOf(experimentId: string): Promise<number[]> {
  const rows = await db
    .select({ version: configVersions.version })
    .from(configVersions)
    .where(eq(configVersions.experimentId, experimentId))
    .orderBy(asc(configVersions.version));
  return rows.map((row) => row.version);
}

async function start(cookie: string, id: string): Promise<void> {
  const res = await postJson("/api/actions/experiment.start", { id }, { cookie });
  expect(res.status).toBe(200);
}

async function pause(cookie: string, id: string): Promise<void> {
  const res = await postJson("/api/actions/experiment.pause", { id }, { cookie });
  expect(res.status).toBe(200);
}

async function conclude(
  cookie: string,
  id: string,
  decision: ConclusionDecision,
): Promise<void> {
  const res = await postJson(
    "/api/actions/experiment.conclude",
    { id, decision },
    { cookie },
  );
  expect(res.status).toBe(200);
}

const rollback: ConclusionDecision = {
  type: "rollback",
  reason: "guardrail regression",
};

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

describe("experiment transition guard", () => {
  it("lets only one of two concurrent starts win", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    const ctx = () => actionContext(db, tenantId, userId);

    // A competing start commits draft → running after the outer handler has
    // read the experiment but before its batch lands.
    const racingDb = withPreBatch(db, async () => {
      const winner = await startExperimentAction.handler(ctx(), {
        id: created.id,
      });
      expect(winner).toMatchObject({ status: "running", configVersion: 2 });
    });

    await expect(
      startExperimentAction.handler(
        actionContext(racingDb, tenantId, userId),
        { id: created.id },
      ),
    ).rejects.toMatchObject({ status: 409, code: "invalid_status" });

    // The state moved exactly once and the loser recorded no config version.
    expect(await statusOf(created.id)).toBe("running");
    expect(await versionsOf(created.id)).toEqual([1, 2]);
  });

  it("lets only one of two concurrent pauses win", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    await start(cookie, created.id);
    const ctx = () => actionContext(db, tenantId, userId);

    const racingDb = withPreBatch(db, async () => {
      const winner = await pauseExperimentAction.handler(ctx(), {
        id: created.id,
      });
      expect(winner).toMatchObject({ status: "paused", configVersion: 3 });
    });

    await expect(
      pauseExperimentAction.handler(
        actionContext(racingDb, tenantId, userId),
        { id: created.id },
      ),
    ).rejects.toMatchObject({ status: 409, code: "invalid_status" });

    expect(await statusOf(created.id)).toBe("paused");
    expect(await versionsOf(created.id)).toEqual([1, 2, 3]);
  });

  it("lets only one of two concurrent resumes win", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    await start(cookie, created.id);
    await pause(cookie, created.id);
    const ctx = () => actionContext(db, tenantId, userId);

    const racingDb = withPreBatch(db, async () => {
      const winner = await resumeExperimentAction.handler(ctx(), {
        id: created.id,
      });
      expect(winner).toMatchObject({ status: "running", configVersion: 4 });
    });

    await expect(
      resumeExperimentAction.handler(
        actionContext(racingDb, tenantId, userId),
        { id: created.id },
      ),
    ).rejects.toMatchObject({ status: 409, code: "invalid_status" });

    expect(await statusOf(created.id)).toBe("running");
    expect(await versionsOf(created.id)).toEqual([1, 2, 3, 4]);
  });

  it("lets only one of two concurrent concludes win", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    await start(cookie, created.id);
    const ctx = () => actionContext(db, tenantId, userId);

    const racingDb = withPreBatch(db, async () => {
      const winner = await concludeExperimentAction.handler(ctx(), {
        id: created.id,
        decision: rollback,
      });
      expect(winner).toMatchObject({
        status: "concluded",
        configVersion: 3,
      });
    });

    await expect(
      concludeExperimentAction.handler(
        actionContext(racingDb, tenantId, userId),
        { id: created.id, decision: rollback },
      ),
    ).rejects.toMatchObject({ status: 409, code: "invalid_status" });

    expect(await statusOf(created.id)).toBe("concluded");
    expect(await versionsOf(created.id)).toEqual([1, 2, 3]);
  });

  it("lets only one of two concurrent archives win", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    await start(cookie, created.id);
    await conclude(cookie, created.id, rollback);
    const ctx = () => actionContext(db, tenantId, userId);

    const racingDb = withPreBatch(db, async () => {
      const winner = await archiveExperimentAction.handler(ctx(), {
        id: created.id,
      });
      expect(winner).toMatchObject({ status: "archived", configVersion: 4 });
    });

    await expect(
      archiveExperimentAction.handler(
        actionContext(racingDb, tenantId, userId),
        { id: created.id },
      ),
    ).rejects.toMatchObject({ status: 409, code: "invalid_status" });

    expect(await statusOf(created.id)).toBe("archived");
    expect(await versionsOf(created.id)).toEqual([1, 2, 3, 4]);
  });

  it("lets only one of a concurrent pause and conclude win", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    await start(cookie, created.id);
    const ctx = () => actionContext(db, tenantId, userId);

    // Both edges are legal from `running`, so the loser must be rejected by the
    // source-status predicate rather than the initial state check.
    const racingDb = withPreBatch(db, async () => {
      const winner = await pauseExperimentAction.handler(ctx(), {
        id: created.id,
      });
      expect(winner).toMatchObject({ status: "paused", configVersion: 3 });
    });

    await expect(
      concludeExperimentAction.handler(
        actionContext(racingDb, tenantId, userId),
        { id: created.id, decision: rollback },
      ),
    ).rejects.toMatchObject({ status: 409, code: "invalid_status" });

    expect(await statusOf(created.id)).toBe("paused");
    expect(await versionsOf(created.id)).toEqual([1, 2, 3]);
  });

  it("lets only one of a concurrent resume and conclude win", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    await start(cookie, created.id);
    await pause(cookie, created.id);
    const ctx = () => actionContext(db, tenantId, userId);

    const racingDb = withPreBatch(db, async () => {
      const winner = await concludeExperimentAction.handler(ctx(), {
        id: created.id,
        decision: rollback,
      });
      expect(winner).toMatchObject({
        status: "concluded",
        configVersion: 4,
      });
    });

    await expect(
      resumeExperimentAction.handler(
        actionContext(racingDb, tenantId, userId),
        { id: created.id },
      ),
    ).rejects.toMatchObject({ status: 409, code: "invalid_status" });

    expect(await statusOf(created.id)).toBe("concluded");
    expect(await versionsOf(created.id)).toEqual([1, 2, 3, 4]);
  });

  it("returns 404 when the raced experiment disappears", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);

    const racingDb = withPreBatch(db, async () => {
      await db
        .delete(configVersions)
        .where(eq(configVersions.experimentId, created.id));
      await db.delete(variants).where(eq(variants.experimentId, created.id));
      await db.delete(experiments).where(eq(experiments.id, created.id));
    });

    await expect(
      startExperimentAction.handler(
        actionContext(racingDb, tenantId, userId),
        { id: created.id },
      ),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});

describe("experiment update guard", () => {
  it("lets only one of two concurrent updates claim the same config version", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    const ctx = () => actionContext(db, tenantId, userId);

    // Two non-structural updates both read max(version) = 1 and therefore both
    // compute version 2. The winner commits inside the loser's batch window; the
    // loser must be a clean 409, not an unhandled unique-index collision (500).
    const racingDb = withPreBatch(db, async () => {
      const winner = await updateExperimentAction.handler(ctx(), {
        id: created.id,
        name: "Winner",
      });
      expect(winner).toMatchObject({ configVersion: 2 });
    });

    await expect(
      updateExperimentAction.handler(actionContext(racingDb, tenantId, userId), {
        id: created.id,
        name: "Loser",
      }),
    ).rejects.toMatchObject({ status: 409, code: "experiment_locked" });

    const [row] = await db
      .select({ name: experiments.name })
      .from(experiments)
      .where(eq(experiments.id, created.id));
    expect(row?.name).toBe("Winner");
    expect(await versionsOf(created.id)).toEqual([1, 2]);
  });

  it("rejects a transition that raced an update before its batch with a clean 409", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    const layerId = await makeLayer(cookie);
    const created = await createExperimentBody(cookie, layerId);
    const ctx = () => actionContext(db, tenantId, userId);

    // The update commits version 2 but leaves the status at draft, so only the
    // version-slot predicate can reject the transition's batch.
    const racingDb = withPreBatch(db, async () => {
      const winner = await updateExperimentAction.handler(ctx(), {
        id: created.id,
        name: "Updated before start",
      });
      expect(winner).toMatchObject({ configVersion: 2 });
    });

    await expect(
      startExperimentAction.handler(
        actionContext(racingDb, tenantId, userId),
        { id: created.id },
      ),
    ).rejects.toMatchObject({ status: 409, code: "invalid_status" });

    expect(await statusOf(created.id)).toBe("draft");
    expect(await versionsOf(created.id)).toEqual([1, 2]);
    const [row] = await db
      .select({ name: experiments.name })
      .from(experiments)
      .where(eq(experiments.id, created.id));
    expect(row?.name).toBe("Updated before start");
  });
});
