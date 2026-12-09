/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseBatch } from "@trafficlab/core/db/database";
import { dispatchAction, type Actor } from "../src/actions";
import { createDb, type DrizzleDb } from "../src/db/client";
import { actionBase } from "./support/action-base";
import {
  auditLogs,
  configVersions,
  eventDedup,
  eventWebhooks,
  experimentLinks,
  experimentMetrics,
  experiments,
  layers,
  linkConfigs,
  memberships,
  metricDefinitions,
  qjRounds,
  rollups,
  setupState,
  tenants,
  users,
  variantQjData,
  variants,
} from "../src/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

/** Pinned Cloudflare queue message limit. */
const MAX_QUEUE_MESSAGE_BYTES = 128 * 1024;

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

type Role = "tenant_admin" | "experimenter" | "viewer";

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

/** Exact wire size of a queue message: JSON serialized, UTF-8 bytes. */
function messageBytes(message: unknown): number {
  return new TextEncoder().encode(JSON.stringify(message)).byteLength;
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

async function seedActor(role: Role = "viewer"): Promise<{
  tenantId: string;
  actor: Actor;
}> {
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
      role,
      authMethod: "session",
    },
  };
}

/** Insert a layer + running experiment (and optionally its variants). */
async function seedExperiment(
  tenantId: string,
  userId: string,
  variantKeys: Array<{ key: string; isControl: boolean }> = [],
): Promise<string> {
  const layerId = crypto.randomUUID();
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `layer-${layerId}`,
    salt: "0123456789abcdef",
  });
  const experimentId = crypto.randomUUID();
  await db.insert(experiments).values({
    id: experimentId,
    tenantId,
    layerId,
    name: "Checkout",
    status: "running",
    rangeStart: 0,
    rangeEnd: 1000,
    createdBy: userId,
  });
  if (variantKeys.length > 0) {
    const share = Math.floor(1000 / variantKeys.length);
    await db.insert(variants).values(
      variantKeys.map((variant, index) => ({
        id: crypto.randomUUID(),
        experimentId,
        key: variant.key,
        name: variant.key,
        payload: {},
        subStart: index * share,
        subEnd:
          index === variantKeys.length - 1 ? 1000 : (index + 1) * share,
        isControl: variant.isControl,
      })),
    );
  }
  return experimentId;
}

/**
 * Wrap a drizzle db and record every `unitOfWork()` statement list. Everything
 * else is bound straight through, so the action sees a normal database.
 */
function recordingDb(real: DrizzleDb): {
  db: DrizzleDb;
  batches: DatabaseBatch[][];
} {
  type Build = Parameters<DrizzleDb["unitOfWork"]>[0];
  const batches: DatabaseBatch[][] = [];
  const realUnitOfWork = real.unitOfWork.bind(real);
  const proxy = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "unitOfWork") {
        return async (build: Build) => {
          let recorded: readonly DatabaseBatch[] | undefined;
          const result = await realUnitOfWork((tx) => {
            recorded = build(tx);
            return recorded;
          });
          if (recorded !== undefined) batches.push([...recorded]);
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as DrizzleDb;
  return { db: proxy, batches };
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(qjRounds);
  await db.delete(variantQjData);
  await db.delete(experimentLinks);
  await db.delete(rollups);
  await db.delete(experimentMetrics);
  await db.delete(metricDefinitions);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(linkConfigs);
  await db.delete(eventDedup);
  await db.delete(eventWebhooks);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("event.ingest queue size guard", () => {
  it("does not enqueue a message over 128KiB and counts its rows invalid", async () => {
    const { tenantId, actor } = await seedActor();
    const experimentId = await seedExperiment(tenantId, actor.userId!);

    // One oversized row drags the whole request message past the limit; the
    // producer must not hand Cloudflare a message it will reject.
    const events = Array.from({ length: 5 }, (_, index) =>
      makeEvent({
        experiment_id: experimentId,
        unit_id: `unit-${index}`,
        props:
          index === 2
            ? { payload: "é".repeat(70_000) }
            : { payload: "ok" },
      }),
    );
    expect(messageBytes({ events })).toBeGreaterThan(MAX_QUEUE_MESSAGE_BYTES);

    const { queue, send } = mockQueue();
    const out = (await dispatchAction(
      actionBase(db, queue),
      actor,
      "event.ingest",
      { events },
    )) as IngestBody;

    expect(out).toEqual({
      accepted: 0,
      invalid: 5,
      invalid_samples: [
        { index: 0, reason: "message_too_large" },
        { index: 1, reason: "message_too_large" },
        { index: 2, reason: "message_too_large" },
      ],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("still enqueues a message that fits under 128KiB", async () => {
    const { tenantId, actor } = await seedActor();
    const experimentId = await seedExperiment(tenantId, actor.userId!);

    const events = Array.from({ length: 100 }, (_, index) =>
      makeEvent({
        experiment_id: experimentId,
        unit_id: `unit-${index}`,
        props: { payload: "x".repeat(500) },
      }),
    );
    expect(messageBytes({ events })).toBeLessThanOrEqual(
      MAX_QUEUE_MESSAGE_BYTES,
    );

    const { queue, send } = mockQueue();
    const out = (await dispatchAction(
      actionBase(db, queue),
      actor,
      "event.ingest",
      { events },
    )) as IngestBody;

    expect(out).toEqual({ accepted: 100, invalid: 0, invalid_samples: [] });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("delivers a message of exactly 128KiB and rejects one byte over", async () => {
    const { tenantId, actor } = await seedActor();
    const experimentId = await seedExperiment(tenantId, actor.userId!);

    /** One event padded so its single-event queue message is exactly `bytes`. */
    function eventOfSize(bytes: number): EventInput {
      const base = makeEvent({
        experiment_id: experimentId,
        props: { payload: "" },
      });
      const overhead = messageBytes({ events: [base] });
      const padding = bytes - overhead;
      expect(padding).toBeGreaterThanOrEqual(0);
      return { ...base, props: { payload: "x".repeat(padding) } };
    }

    const exact = eventOfSize(MAX_QUEUE_MESSAGE_BYTES);
    expect(messageBytes({ events: [exact] })).toBe(MAX_QUEUE_MESSAGE_BYTES);

    const exactQueue = mockQueue();
    const exactOut = (await dispatchAction(
      actionBase(db, exactQueue.queue),
      actor,
      "event.ingest",
      { events: [exact] },
    )) as IngestBody;
    expect(exactOut).toEqual({
      accepted: 1,
      invalid: 0,
      invalid_samples: [],
    });
    expect(exactQueue.send).toHaveBeenCalledTimes(1);

    const over = eventOfSize(MAX_QUEUE_MESSAGE_BYTES + 1);
    expect(messageBytes({ events: [over] })).toBe(
      MAX_QUEUE_MESSAGE_BYTES + 1,
    );

    const overQueue = mockQueue();
    const overOut = (await dispatchAction(
      actionBase(db, overQueue.queue),
      actor,
      "event.ingest",
      { events: [over] },
    )) as IngestBody;
    expect(overOut).toEqual({
      accepted: 0,
      invalid: 1,
      invalid_samples: [{ index: 0, reason: "message_too_large" }],
    });
    expect(overQueue.send).not.toHaveBeenCalled();
  });
});

describe("link.qjFail", () => {
  async function seedRounds(
    experimentId: string,
    rows: Array<{ variantKey: string; status: string; error?: string | null }>,
  ): Promise<void> {
    await db.insert(qjRounds).values(
      rows.map((row, index) => ({
        id: crypto.randomUUID(),
        experimentId,
        variantKey: row.variantKey,
        batch: 1,
        status: row.status as "creating" | "rating" | "done" | "failed",
        error: row.error ?? null,
      })),
    );
  }

  function qjFail(
    eventsQueue: Queue,
    actor: Actor,
    experimentId: string,
  ): Promise<unknown> {
    return dispatchAction(
      actionBase(db, eventsQueue),
      actor,
      "link.qjFail",
      { experiment_id: experimentId },
    );
  }

  it("force-fails only active rows, leaves terminal rows untouched, and is idempotent", async () => {
    const { tenantId, actor } = await seedActor("tenant_admin");
    const experimentId = await seedExperiment(tenantId, actor.userId!);
    await seedRounds(experimentId, [
      { variantKey: "control", status: "creating" },
      { variantKey: "treatment", status: "rating", error: "transient" },
      { variantKey: "legacy", status: "done" },
      { variantKey: "broken", status: "failed", error: "http_error" },
    ]);

    const { queue } = mockQueue();
    await expect(qjFail(queue, actor, experimentId)).resolves.toEqual({
      failed: 2,
    });

    const rows = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    const byKey = new Map(rows.map((row) => [row.variantKey, row]));
    expect(byKey.get("control")).toMatchObject({
      status: "failed",
      error: "operator_force_fail",
    });
    expect(byKey.get("treatment")).toMatchObject({
      status: "failed",
      error: "operator_force_fail",
    });
    // Terminal rows keep their status and error verbatim.
    expect(byKey.get("legacy")).toMatchObject({ status: "done", error: null });
    expect(byKey.get("broken")).toMatchObject({
      status: "failed",
      error: "http_error",
    });

    // A repeat call has no live rows left and reports nothing changed.
    await expect(qjFail(queue, actor, experimentId)).resolves.toEqual({
      failed: 0,
    });
  });

  it("allows experimenters and admins but not viewers", async () => {
    const { tenantId, actor: admin } = await seedActor("tenant_admin");
    const experimentId = await seedExperiment(tenantId, admin.userId!);
    await seedRounds(experimentId, [
      { variantKey: "control", status: "rating" },
    ]);

    const { queue } = mockQueue();
    const experimenter: Actor = {
      ...admin,
      userId: crypto.randomUUID(),
      role: "experimenter",
    };
    await expect(qjFail(queue, experimenter, experimentId)).resolves.toEqual({
      failed: 1,
    });

    const viewer: Actor = { ...admin, userId: crypto.randomUUID(), role: "viewer" };
    await expect(qjFail(queue, viewer, experimentId)).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
  });

  it("is tenant-scoped: a cross-tenant experiment id is 404 and rows stay active", async () => {
    const { tenantId, actor: owner } = await seedActor("tenant_admin");
    const experimentId = await seedExperiment(tenantId, owner.userId!);
    await seedRounds(experimentId, [
      { variantKey: "control", status: "creating" },
    ]);

    const { actor: outsider } = await seedActor("tenant_admin");
    const { queue } = mockQueue();
    await expect(qjFail(queue, outsider, experimentId)).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });

    const [row] = await db
      .select()
      .from(qjRounds)
      .where(eq(qjRounds.experimentId, experimentId));
    expect(row?.status).toBe("creating");
  });
});

describe("experiment.qj.configure atomicity", () => {
  const QUERIES_CSV = "text\nred shoes\n";
  const variantData = (prefix: string) => [
    { variant_key: "control", results_csv: `${prefix}-control` },
    { variant_key: "treatment", results_csv: `${prefix}-treatment` },
  ];

  function configure(
    database: DrizzleDb,
    actor: Actor,
    experimentId: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const { queue } = mockQueue();
    return dispatchAction(
      actionBase(database, queue),
      actor,
      "experiment.qj.configure",
      { experiment_id: experimentId, enabled: true, ...body },
    );
  }

  it("writes the link row and every variant row in one atomic batch", async () => {
    const { tenantId, actor } = await seedActor("tenant_admin");
    const experimentId = await seedExperiment(tenantId, actor.userId!, [
      { key: "control", isControl: true },
      { key: "treatment", isControl: false },
    ]);

    const recording = recordingDb(db);
    await expect(
      configure(recording.db, actor, experimentId, {
        queries_csv: QUERIES_CSV,
        variant_data: variantData("v1"),
      }),
    ).resolves.toEqual({ ok: true });

    // One batch: link upsert + stale-row delete + one upsert per variant.
    expect(recording.batches).toHaveLength(1);
    expect(recording.batches[0]).toHaveLength(4);

    const [link] = await db
      .select()
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experimentId));
    expect(link).toMatchObject({
      qjEnabled: true,
      qjQueriesCsv: QUERIES_CSV,
    });

    const data = await db
      .select()
      .from(variantQjData)
      .where(eq(variantQjData.experimentId, experimentId));
    expect(
      data.map((row) => ({
        variantKey: row.variantKey,
        resultsCsv: row.resultsCsv,
      })),
    ).toEqual([
      { variantKey: "control", resultsCsv: "v1-control" },
      { variantKey: "treatment", resultsCsv: "v1-treatment" },
    ]);
  });

  it("keeps concurrent configurations coherent (last complete batch wins)", async () => {
    const { tenantId, actor } = await seedActor("tenant_admin");
    const experimentId = await seedExperiment(tenantId, actor.userId!, [
      { key: "control", isControl: true },
      { key: "treatment", isControl: false },
    ]);

    const recording = recordingDb(db);
    await Promise.all([
      configure(recording.db, actor, experimentId, {
        queries_csv: "queries-a",
        variant_data: variantData("a"),
      }),
      configure(recording.db, actor, experimentId, {
        queries_csv: "queries-b",
        variant_data: variantData("b"),
      }),
    ]);

    expect(recording.batches).toHaveLength(2);

    const [link] = await db
      .select()
      .from(experimentLinks)
      .where(eq(experimentLinks.experimentId, experimentId));
    const data = await db
      .select()
      .from(variantQjData)
      .where(eq(variantQjData.experimentId, experimentId));

    // The link row and the variant rows must come from the same request: a
    // split write could leave queries-a paired with b-* results.
    const prefix =
      link?.qjQueriesCsv === "queries-a"
        ? "a"
        : link?.qjQueriesCsv === "queries-b"
          ? "b"
          : null;
    expect(prefix).not.toBeNull();
    expect(
      data.map((row) => ({
        variantKey: row.variantKey,
        resultsCsv: row.resultsCsv,
      })),
    ).toEqual([
      { variantKey: "control", resultsCsv: `${prefix}-control` },
      { variantKey: "treatment", resultsCsv: `${prefix}-treatment` },
    ]);
  });
});
