/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import type { EventInput, EventIngestMessage } from "../src/actions/event";
import { createDb } from "../src/db/client";
import { actionBase } from "./support/action-base";
import {
  auditLogs,
  dimensionSets,
  eventDedup,
  experimentMetrics,
  eventWebhooks,
  experiments,
  layers,
  metricDefinitions,
  rollupFacts,
  rollups,
  tenants,
  users,
  variants,
} from "../src/db/schema";
import type { Env } from "../src/env";
import { coreConfigFromEnv } from "../src/adapters/core-config";
import {
  handleEventIngestBatch,
  type IngestBatch,
} from "../src/queues/event-ingest";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

/** 2023-11-14T22:13:20.000Z */
const TS = 1_700_000_000_000;

const WEBHOOK_URL = "https://hooks.example.com/trafficlab";

function mockQueue(): Queue {
  return {
    send: vi.fn(),
    sendBatch: vi.fn(),
    metrics: vi.fn(),
  } as unknown as Queue;
}

function base() {
  return actionBase(db, mockQueue());
}

async function seedActor(
  role: Actor["role"] = "tenant_admin",
): Promise<{ tenantId: string; actor: Actor }> {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "Tenant" });
  await db.insert(users).values({
    id: userId,
    email: `${userId}@example.com`,
    name: "Admin",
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

interface SeededExperiment {
  tenantId: string;
  experimentId: string;
  metricId: string;
}

/** Insert a tenant, layer, running experiment, variant, and rate metric. */
async function seedExperiment(): Promise<SeededExperiment> {
  const { tenantId } = await seedActor();

  const layerId = crypto.randomUUID();
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `Layer ${layerId}`,
    salt: "0123456789abcdef",
  });

  const experimentId = crypto.randomUUID();
  await db.insert(experiments).values({
    id: experimentId,
    tenantId,
    layerId,
    name: `Experiment ${experimentId}`,
    status: "running",
    rangeStart: 0,
    rangeEnd: 10_000,
    createdBy: crypto.randomUUID(),
  });

  await db.insert(variants).values({
    id: crypto.randomUUID(),
    experimentId,
    key: "control",
    name: "control",
    payload: {},
    subStart: 0,
    subEnd: 10_000,
    isControl: true,
  });

  const metricId = crypto.randomUUID();
  await db.insert(metricDefinitions).values({
    id: metricId,
    tenantId,
    name: `Metric ${metricId}`,
    eventName: "purchase",
    aggregation: "rate",
    denominatorEvent: null,
    valuePath: null,
    direction: "higher_better",
  });
  await db.insert(experimentMetrics).values({
    id: crypto.randomUUID(),
    experimentId,
    metricId,
  });

  return { tenantId, experimentId, metricId };
}

function makeEvent(
  experimentId: string,
  overrides: Partial<EventInput> = {},
): EventInput {
  return {
    unit_id: "unit-1",
    experiment_id: experimentId,
    variant_id: "control",
    event_name: "purchase",
    ts: TS,
    ...overrides,
  };
}

interface MessageStub {
  id: string;
  timestamp: Date;
  body: EventIngestMessage;
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
}

function makeMessage(body: EventIngestMessage): MessageStub {
  return {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    body,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

async function runConsumer(
  bodies: EventIngestMessage[],
): Promise<MessageStub[]> {
  const messages = bodies.map(makeMessage);
  await handleEventIngestBatch(
    db,
    coreConfigFromEnv(testEnv),
    { messages } as unknown as IngestBatch,
  );
  return messages;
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
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(eventDedup);
  await db.delete(eventWebhooks);
  await db.delete(users);
  await db.delete(tenants);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("event.setWebhook / event.getWebhook", () => {
  it("round-trips the webhook url and null disables it", async () => {
    const { actor } = await seedActor();

    expect(
      await dispatchAction(base(), actor, "event.setWebhook", {
        url: WEBHOOK_URL,
      }),
    ).toEqual({ ok: true });
    expect(
      await dispatchAction(base(), actor, "event.getWebhook", {}),
    ).toEqual({ url: WEBHOOK_URL });

    expect(
      await dispatchAction(base(), actor, "event.setWebhook", { url: null }),
    ).toEqual({ ok: true });
    expect(
      await dispatchAction(base(), actor, "event.getWebhook", {}),
    ).toEqual({ url: null });
  });

  it("writes a summary audit row without persisting the webhook URL", async () => {
    const { actor } = await seedActor();
    const secretUrl = "https://hooks.slack.com/services/T000/B000/SECRET";

    await dispatchAction(base(), actor, "event.setWebhook", { url: secretUrl });

    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "event.setWebhook"));
    expect(audit).toBeDefined();
    expect(audit!.detail).toBeNull();
  });

  it("keeps each tenant's webhook config isolated", async () => {
    const tenantA = await seedActor();
    const tenantB = await seedActor();
    const otherUrl = "https://hooks.example.com/other";

    await dispatchAction(base(), tenantA.actor, "event.setWebhook", {
      url: WEBHOOK_URL,
    });
    await dispatchAction(base(), tenantB.actor, "event.setWebhook", {
      url: otherUrl,
    });

    expect(
      await dispatchAction(base(), tenantA.actor, "event.getWebhook", {}),
    ).toEqual({ url: WEBHOOK_URL });
    expect(
      await dispatchAction(base(), tenantB.actor, "event.getWebhook", {}),
    ).toEqual({ url: otherUrl });

    // Disabling one tenant must not touch the other's config.
    await dispatchAction(base(), tenantA.actor, "event.setWebhook", {
      url: null,
    });
    expect(
      await dispatchAction(base(), tenantB.actor, "event.getWebhook", {}),
    ).toEqual({ url: otherUrl });
  });

  it("restricts webhook config to tenant admins", async () => {
    const { actor } = await seedActor("viewer");

    await expect(
      dispatchAction(base(), actor, "event.setWebhook", { url: WEBHOOK_URL }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      dispatchAction(base(), actor, "event.getWebhook", {}),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });
});

describe("event-ingest webhook forwarding", () => {
  it("POSTs the raw event array to the tenant's webhook", async () => {
    const { tenantId, experimentId } = await seedExperiment();
    await db.insert(eventWebhooks).values({ tenantId, url: WEBHOOK_URL });

    const fetchMock = vi.fn(
      async (_url: RequestInfo | URL, _init?: RequestInit) =>
        new Response("ok", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const events = [
      makeEvent(experimentId, { unit_id: "unit-1" }),
      makeEvent(experimentId, { unit_id: "unit-2", event_name: "exposure" }),
    ];
    const [message] = await runConsumer([{ events }]);

    expect(message!.retry).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(WEBHOOK_URL);
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    expect(JSON.parse(init!.body as string)).toEqual(events);
  });

  it("logs webhook failures and still writes the rollup", async () => {
    const { tenantId, experimentId, metricId } = await seedExperiment();
    await db.insert(eventWebhooks).values({ tenantId, url: WEBHOOK_URL });

    const fetchMock = vi.fn(async () => {
      throw new Error("network down");
    });
    vi.stubGlobal("fetch", fetchMock);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const [message] = await runConsumer([
      { events: [makeEvent(experimentId)] },
    ]);

    expect(message!.retry).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();

    const rows = await db.select().from(rollups);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ metricId, numerator: 1, denominator: 0 });
  });

  it("does not call fetch when the tenant has no webhook configured", async () => {
    const { experimentId } = await seedExperiment();

    const fetchMock = vi.fn(
      async () => new Response("ok", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const [message] = await runConsumer([
      { events: [makeEvent(experimentId)] },
    ]);

    expect(message!.retry).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not forward another tenant's events to a configured webhook", async () => {
    const configured = await seedExperiment();
    const other = await seedExperiment();
    await db
      .insert(eventWebhooks)
      .values({ tenantId: configured.tenantId, url: WEBHOOK_URL });

    const fetchMock = vi.fn(
      async () => new Response("ok", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await runConsumer([{ events: [makeEvent(other.experimentId)] }]);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
