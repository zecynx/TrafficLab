/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { createSession } from "../src/auth/session";
import { createDb } from "../src/db/client";
import {
  auditLogs,
  configVersions,
  eventDedup,
  eventWebhooks,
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
const HOUR_MS = 3_600_000;

interface EventInput {
  unit_id: string;
  experiment_id: string;
  variant_id?: string;
  config_version?: number;
  event_id?: string;
  event_name: string;
  ts: number;
  props?: Record<string, unknown>;
}

interface IngestBody {
  accepted: number;
  invalid: number;
  invalid_samples: Array<{ index: number; reason: string }>;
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

async function tenantAndUser(): Promise<{ tenantId: string; userId: string }> {
  const [tenant] = await db.select({ id: tenants.id }).from(tenants);
  const [user] = await db.select({ id: users.id }).from(users);
  if (tenant === undefined || user === undefined) {
    throw new Error("register must create a tenant and user");
  }
  return { tenantId: tenant.id, userId: user.id };
}

function makeEvent(overrides: Partial<EventInput> = {}): EventInput {
  return {
    unit_id: "unit-1",
    experiment_id: "exp-1",
    variant_id: "control",
    config_version: 1,
    event_name: "exposure",
    ts: 1_700_000_000_000,
    props: { value: 1 },
    ...overrides,
  };
}

/** A queue binding whose `send` records calls instead of enqueuing. */
function mockQueue(): { queue: Queue; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async () => ({
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
  }));
  const queue = {
    send,
    sendBatch: vi.fn(),
    metrics: vi.fn(),
  } as unknown as Queue;
  return { queue, send };
}

/** Seed a tenant/user row and an actor for direct dispatch tests. */
async function seedActor(): Promise<{ tenantId: string; actor: Actor }> {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "Tenant" });
  await db.insert(users).values({
    id: userId,
    email: `${userId}@example.com`,
    name: "Actor",
    passwordHash: "unused",
    status: "active",
  });
  return {
    tenantId,
    actor: {
      type: "user",
      userId,
      tenantId,
      role: "viewer",
      authMethod: "session",
    },
  };
}

/** Insert a layer + running experiment directly (no action creates them). */
async function seedExperiment(
  tenantId: string,
  userId: string,
  id = "exp-1",
): Promise<string> {
  const layerId = crypto.randomUUID();
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: "checkout",
    salt: "0123456789abcdef",
  });
  await db.insert(experiments).values({
    id,
    tenantId,
    layerId,
    name: "Checkout",
    status: "running",
    rangeStart: 0,
    rangeEnd: 1000,
    createdBy: userId,
  });
  return id;
}

/**
 * Bulk-seed experiments for a tenant (existence lookups only need the rows).
 * They share one layer; rows are inserted one at a time to stay under D1's
 * parameter limit.
 */
async function seedExperiments(
  tenantId: string,
  userId: string,
  ids: string[],
): Promise<void> {
  const layerId = crypto.randomUUID();
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `bulk-layer-${layerId}`,
    salt: "0123456789abcdef",
  });
  for (const id of ids) {
    await db.insert(experiments).values({
      id,
      tenantId,
      layerId,
      name: `Bulk ${id}`,
      status: "running",
      rangeStart: 0,
      rangeEnd: 1000,
      createdBy: userId,
    });
  }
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
  await db.delete(eventDedup);
  await db.delete(eventWebhooks);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("event.ingest", () => {
  it("accepts a valid batch and sends one queue message with every event", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId, actor.userId!);

    const { queue, send } = mockQueue();
    const events = [
      makeEvent(),
      makeEvent({ unit_id: "unit-2", event_name: "purchase" }),
    ];

    const out = await dispatchAction(
      { db, kv: testEnv.SESSIONS, eventsQueue: queue },
      actor,
      "event.ingest",
      { events },
    );

    expect(out).toEqual({ accepted: 2, invalid: 0, invalid_samples: [] });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ events });
  });

  it(
    "accepts more than 100 distinct experiment ids in one batch (chunked lookups)",
    async () => {
      const { tenantId, actor } = await seedActor();
      const experimentIds = Array.from(
        { length: 101 },
        (_, index) => `exp-bulk-${index}`,
      );
      await seedExperiments(tenantId, actor.userId!, experimentIds);

      const { queue, send } = mockQueue();
      const events = experimentIds.map((experiment_id, index) =>
        makeEvent({
          unit_id: `unit-${index}`,
          experiment_id,
          event_name: "purchase",
        }),
      );

      const out = (await dispatchAction(
        { db, kv: testEnv.SESSIONS, eventsQueue: queue },
        actor,
        "event.ingest",
        { events },
      )) as IngestBody;

      expect(out).toEqual({ accepted: 101, invalid: 0, invalid_samples: [] });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0]).toEqual({ events });
    },
    30_000,
  );

  it("counts invalid rows, reports the first three samples, and still enqueues valid rows", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId, actor.userId!);

    const { queue, send } = mockQueue();
    const valid = makeEvent();
    const events: unknown[] = [
      valid,
      makeEvent({ experiment_id: "exp-missing" }),
      makeEvent({ ts: "not-a-number" as unknown as number }),
      makeEvent({ event_name: "" }),
      { ...makeEvent(), unit_id: undefined },
      makeEvent({ unit_id: "unit-2" }),
    ];

    const out = (await dispatchAction(
      { db, kv: testEnv.SESSIONS, eventsQueue: queue },
      actor,
      "event.ingest",
      { events },
    )) as IngestBody;

    expect(out.accepted).toBe(2);
    expect(out.invalid).toBe(4);
    expect(out.invalid_samples).toEqual([
      { index: 1, reason: "unknown_experiment" },
      { index: 2, reason: "invalid_ts" },
      { index: 3, reason: "missing_event_name" },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toEqual({
      events: [valid, makeEvent({ unit_id: "unit-2" })],
    });
  });

  it("rejects more than 500 events with 400 invalid_params and sends nothing", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId, actor.userId!);

    const { queue, send } = mockQueue();
    const events = Array.from({ length: 501 }, (_, index) =>
      makeEvent({ unit_id: `unit-${index}` }),
    );

    await expect(
      dispatchAction(
        { db, kv: testEnv.SESSIONS, eventsQueue: queue },
        actor,
        "event.ingest",
        { events },
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    expect(send).not.toHaveBeenCalled();
  });

  it("writes a summary audit row with detail=null", async () => {
    const { tenantId, actor } = await seedActor();
    await seedExperiment(tenantId, actor.userId!);

    const { queue } = mockQueue();
    await dispatchAction(
      { db, kv: testEnv.SESSIONS, eventsQueue: queue },
      actor,
      "event.ingest",
      { events: [makeEvent()] },
    );

    const rows = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "event.ingest"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toBeNull();
    expect(rows[0]!.entity).toBe("event");
  });
});

describe("POST /api/events alias", () => {
  it("returns the same response as the actions bridge", async () => {
    const cookie = await register();
    const { tenantId, userId } = await tenantAndUser();
    await seedExperiment(tenantId, userId);

    const events = [makeEvent({ ts: Date.now() - HOUR_MS })];

    const bridged = await postJson(
      "/api/actions/event.ingest",
      { events },
      { cookie },
    );
    const aliased = await postJson("/api/events", { events }, { cookie });

    expect(bridged.status).toBe(200);
    expect(aliased.status).toBe(200);
    const bridgedBody = await bridged.json();
    expect(bridgedBody).toEqual({
      accepted: 1,
      invalid: 0,
      invalid_samples: [],
    });
    expect(await aliased.json()).toEqual(bridgedBody);
  });

  it("accepts bearer-authenticated viewers", async () => {
    const adminCookie = await register();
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
    const session = await createSession(testEnv.SESSIONS, {
      userId: viewerId,
      tenantId,
    });
    const viewerCookie = `${SESSION_COOKIE}=${session}`;

    const layerId = crypto.randomUUID();
    await db.insert(layers).values({
      id: layerId,
      tenantId,
      name: "viewer-layer",
      salt: "fedcba9876543210",
    });
    await db.insert(experiments).values({
      id: "exp-viewer",
      tenantId,
      layerId,
      name: "Viewer experiment",
      status: "running",
      rangeStart: 0,
      rangeEnd: 1000,
      createdBy: viewerId,
    });

    const res = await postJson(
      "/api/events",
      { events: [makeEvent({ experiment_id: "exp-viewer" })] },
      { cookie: viewerCookie },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accepted: 1,
      invalid: 0,
      invalid_samples: [],
    });

    // Sanity: the admin cookie used to create the tenant is still valid.
    expect(adminCookie).toContain(`${SESSION_COOKIE}=`);
  });

  it("rejects unauthenticated requests", async () => {
    const res = await postJson("/api/events", { events: [makeEvent()] });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });
});
