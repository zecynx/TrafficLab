/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventInput, EventIngestMessage } from "../src/actions/event";
import { bucketFor } from "../src/bucketing/hash";
import { createDb } from "../src/db/client";
import {
  dimensionSets,
  eventDedup,
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  rollupFacts,
  rollups,
  tenants,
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
const DAY = "2023-11-14";

const SALT = "0123456789abcdef";

interface SeededExperiment {
  tenantId: string;
  layerId: string;
  experimentId: string;
  salt: string;
}

interface VariantSeed {
  key: string;
  subStart: number;
  subEnd: number;
  isControl?: boolean;
}

/**
 * Insert a layer + experiment + variants. Defaults to a running experiment
 * whose two variants split the whole bucket space at 5000.
 */
async function seedExperiment(
  options: {
    status?: "running" | "paused";
    variants?: VariantSeed[];
  } = {},
): Promise<SeededExperiment> {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({
    id: tenantId,
    name: `Tenant ${tenantId}`,
  });

  const layerId = crypto.randomUUID();
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `Layer ${layerId}`,
    salt: SALT,
  });

  const experimentId = crypto.randomUUID();
  await db.insert(experiments).values({
    id: experimentId,
    tenantId,
    layerId,
    name: `Experiment ${experimentId}`,
    status: options.status ?? "running",
    rangeStart: 0,
    rangeEnd: 10_000,
    createdBy: crypto.randomUUID(),
  });

  const variantSeeds = options.variants ?? [
    { key: "control", subStart: 0, subEnd: 5000, isControl: true },
    { key: "treatment", subStart: 5000, subEnd: 10_000 },
  ];
  for (const seed of variantSeeds) {
    await db.insert(variants).values({
      id: crypto.randomUUID(),
      experimentId,
      key: seed.key,
      name: seed.key,
      payload: {},
      subStart: seed.subStart,
      subEnd: seed.subEnd,
      isControl: seed.isControl ?? false,
    });
  }

  return { tenantId, layerId, experimentId, salt: SALT };
}

async function attachMetric(
  tenantId: string,
  experimentId: string,
  overrides: {
    eventName?: string;
    aggregation?: "rate" | "count" | "mean";
    denominatorEvent?: string | null;
    valuePath?: string | null;
  } = {},
): Promise<string> {
  const metricId = crypto.randomUUID();
  await db.insert(metricDefinitions).values({
    id: metricId,
    tenantId,
    name: `Metric ${metricId}`,
    eventName: overrides.eventName ?? "purchase",
    aggregation: overrides.aggregation ?? "rate",
    denominatorEvent: overrides.denominatorEvent ?? null,
    valuePath: overrides.valuePath ?? null,
    direction: "higher_better",
  });
  await db.insert(experimentMetrics).values({
    id: crypto.randomUUID(),
    experimentId,
    metricId,
  });
  return metricId;
}

/**
 * Bulk-seed `count` running experiments under one tenant, each with one
 * control variant and one attached rate metric. Used to exercise a consumer
 * message with more distinct experiment ids than D1's bound-parameter limit.
 */
async function seedBulkExperiments(count: number): Promise<{
  experimentIds: string[];
}> {
  const tenantId = crypto.randomUUID();
  const layerId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "Bulk tenant" });
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: "Bulk layer",
    salt: SALT,
  });

  const experimentIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const experimentId = `bulk-exp-${index}`;
    const metricId = `bulk-metric-${index}`;
    experimentIds.push(experimentId);

    await db.insert(experiments).values({
      id: experimentId,
      tenantId,
      layerId,
      name: `Bulk ${index}`,
      status: "running",
      rangeStart: 0,
      rangeEnd: 10_000,
      createdBy: crypto.randomUUID(),
    });
    await db.insert(variants).values({
      id: `bulk-variant-${index}`,
      experimentId,
      key: "control",
      name: "Control",
      payload: {},
      subStart: 0,
      subEnd: 10_000,
      isControl: true,
    });
    await db.insert(metricDefinitions).values({
      id: metricId,
      tenantId,
      name: `Bulk metric ${index}`,
      eventName: "purchase",
      aggregation: "rate",
      direction: "higher_better",
    });
    await db.insert(experimentMetrics).values({
      id: `bulk-link-${index}`,
      experimentId,
      metricId,
      isPrimary: true,
    });
  }

  return { experimentIds };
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

/**
 * Invoke the consumer the same way the runtime would, with fabricated
 * messages. The real `ack` is implicit (returning normally), so tests assert
 * `retry` instead.
 */
async function runConsumer(
  bodies: EventIngestMessage[],
  targetEnv: Env = testEnv,
): Promise<MessageStub[]> {
  const messages = bodies.map(makeMessage);
  await handleEventIngestBatch(
    createDb(targetEnv),
    coreConfigFromEnv(targetEnv),
    { messages } as unknown as IngestBatch,
  );
  return messages;
}

async function rollupRows(experimentId: string, metricId: string) {
  return db
    .select()
    .from(rollups)
    .where(
      and(
        eq(rollups.experimentId, experimentId),
        eq(rollups.metricId, metricId),
      ),
    );
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(rollups);
  await db.delete(rollupFacts);
  await db.delete(dimensionSets);
  await db.delete(experimentMetrics);
  await db.delete(metricDefinitions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(eventDedup);
  await db.delete(tenants);
});

describe("event-ingest queue consumer", () => {
  it("aggregates rate metrics as numerator events over denominator events", async () => {
    const { tenantId, experimentId } = await seedExperiment();
    const metricId = await attachMetric(tenantId, experimentId, {
      eventName: "purchase",
      aggregation: "rate",
      denominatorEvent: null,
    });

    const purchases = Array.from({ length: 3 }, (_, index) =>
      makeEvent(experimentId, {
        unit_id: `buyer-${index}`,
        event_name: "purchase",
      }),
    );
    const exposures = Array.from({ length: 10 }, (_, index) =>
      makeEvent(experimentId, {
        unit_id: `viewer-${index}`,
        event_name: "exposure",
      }),
    );

    const [message] = await runConsumer([{ events: [...purchases, ...exposures] }]);

    expect(message!.retry).not.toHaveBeenCalled();
    const rows = await rollupRows(experimentId, metricId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      experimentId,
      variantKey: "control",
      metricId,
      day: DAY,
      source: "ingest",
      numerator: 3,
      denominator: 10,
    });
  });

  it("aggregates count metrics as event count over exposure count", async () => {
    const { tenantId, experimentId } = await seedExperiment();
    const metricId = await attachMetric(tenantId, experimentId, {
      eventName: "click",
      aggregation: "count",
      denominatorEvent: null,
    });

    const clicks = Array.from({ length: 5 }, (_, index) =>
      makeEvent(experimentId, {
        unit_id: `clicker-${index}`,
        event_name: "click",
      }),
    );
    const exposures = Array.from({ length: 10 }, (_, index) =>
      makeEvent(experimentId, {
        unit_id: `viewer-${index}`,
        event_name: "exposure",
      }),
    );

    await runConsumer([{ events: [...clicks, ...exposures] }]);

    const rows = await rollupRows(experimentId, metricId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ numerator: 5, denominator: 10 });
  });

  it("aggregates mean metrics as value sum over numeric-row count, ignoring non-numeric rows", async () => {
    const { tenantId, experimentId } = await seedExperiment();
    const metricId = await attachMetric(tenantId, experimentId, {
      eventName: "purchase",
      aggregation: "mean",
      valuePath: null,
    });

    const events = [
      makeEvent(experimentId, { props: { value: 10 } }),
      makeEvent(experimentId, { props: { value: 20 } }),
      makeEvent(experimentId, { props: { value: 30 } }),
      makeEvent(experimentId, { props: { value: "not-a-number" } }),
      makeEvent(experimentId, {}),
    ];

    await runConsumer([{ events }]);

    const rows = await rollupRows(experimentId, metricId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      numerator: 60,
      denominator: 3,
      // Hand-computed x² accumulator: 10² + 20² + 30² = 1400.
      sumSquares: 1400,
    });
  });

  it("accumulates sum_squares additively across deliveries", async () => {
    const { tenantId, experimentId } = await seedExperiment();
    const metricId = await attachMetric(tenantId, experimentId, {
      eventName: "purchase",
      aggregation: "mean",
      valuePath: null,
    });

    await runConsumer([
      {
        events: [
          makeEvent(experimentId, { event_id: "mean-1", props: { value: 10 } }),
          makeEvent(experimentId, { event_id: "mean-2", props: { value: 20 } }),
        ],
      },
    ]);
    await runConsumer([
      {
        events: [
          makeEvent(experimentId, { event_id: "mean-3", props: { value: 30 } }),
        ],
      },
    ]);

    const rows = await rollupRows(experimentId, metricId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      numerator: 60,
      denominator: 3,
      sumSquares: 1400,
    });
  });

  it("counts an event_id delivered twice only once", async () => {
    const { tenantId, experimentId } = await seedExperiment();
    const metricId = await attachMetric(tenantId, experimentId, {
      eventName: "purchase",
      aggregation: "rate",
      denominatorEvent: null,
    });

    const duplicate = makeEvent(experimentId, {
      unit_id: "dup-unit",
      event_id: "evt-duplicate",
    });
    const unique = makeEvent(experimentId, {
      unit_id: "other-unit",
      event_name: "purchase",
    });

    const [first, second] = await runConsumer([
      { events: [duplicate] },
      { events: [duplicate, unique] },
    ]);

    expect(first!.retry).not.toHaveBeenCalled();
    expect(second!.retry).not.toHaveBeenCalled();
    const rows = await rollupRows(experimentId, metricId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.numerator).toBe(2);
    expect(await db.select().from(eventDedup)).toHaveLength(1);
  });

  it("resolves missing or mismatched variant_id against the live running config", async () => {
    const { tenantId, layerId, experimentId, salt } = await seedExperiment();
    const metricId = await attachMetric(tenantId, experimentId, {
      eventName: "purchase",
      aggregation: "rate",
      denominatorEvent: null,
    });

    const unitId = "unit-attribution";
    const bucket = await bucketFor(unitId, layerId, salt);
    const expectedKey = bucket < 5000 ? "control" : "treatment";
    const explicitKey = expectedKey === "control" ? "treatment" : "control";

    const events = [
      // No variant_id: the consumer must compute attribution.
      makeEvent(experimentId, {
        unit_id: unitId,
        variant_id: undefined,
        event_name: "purchase",
      }),
      // A variant key that does not exist in this experiment: fall back too.
      makeEvent(experimentId, {
        unit_id: unitId,
        variant_id: "does-not-exist",
        event_name: "purchase",
      }),
      // A matching variant key wins over the computed attribution.
      makeEvent(experimentId, {
        unit_id: unitId,
        variant_id: explicitKey,
        event_name: "purchase",
      }),
    ];

    await runConsumer([{ events }]);

    const rows = await rollupRows(experimentId, metricId);
    const numeratorByVariant = new Map(
      rows.map((row) => [row.variantKey, row.numerator]),
    );
    expect(numeratorByVariant.get(expectedKey)).toBe(2);
    expect(numeratorByVariant.get(explicitKey)).toBe(1);
    expect(rows.reduce((total, row) => total + row.numerator, 0)).toBe(3);
  });

  it("skips rows whose experiment is not running and attribution must be computed", async () => {
    const { tenantId, experimentId } = await seedExperiment({
      status: "paused",
    });
    await attachMetric(tenantId, experimentId, {
      eventName: "purchase",
      aggregation: "rate",
      denominatorEvent: null,
    });

    const [message] = await runConsumer([
      {
        events: [
          makeEvent(experimentId, {
            variant_id: undefined,
            event_name: "purchase",
          }),
        ],
      },
    ]);

    expect(message!.retry).not.toHaveBeenCalled();
    expect(await db.select().from(rollups)).toHaveLength(0);
  });

  it("retries the message when the database throws", async () => {
    const { tenantId, experimentId } = await seedExperiment();
    await attachMetric(tenantId, experimentId, {
      eventName: "purchase",
      aggregation: "rate",
      denominatorEvent: null,
    });

    const brokenDb = {
      prepare() {
        throw new Error("D1 unavailable");
      },
      batch() {
        throw new Error("D1 unavailable");
      },
      exec() {
        throw new Error("D1 unavailable");
      },
    } as unknown as D1Database;
    const brokenEnv = { DB: brokenDb } as unknown as Env;

    const [message] = await runConsumer(
      [
        {
          events: [
            makeEvent(experimentId, {
              event_id: "evt-db-failure",
              event_name: "purchase",
            }),
          ],
        },
      ],
      brokenEnv,
    );

    expect(message!.retry).toHaveBeenCalledTimes(1);
    expect(message!.ack).not.toHaveBeenCalled();
    expect(await db.select().from(rollups)).toHaveLength(0);
  });

  it("skips rows for experiments without attached metrics and writes no rollup", async () => {
    const { experimentId } = await seedExperiment();

    const [message] = await runConsumer([
      {
        events: [
          makeEvent(experimentId, {
            event_id: "evt-no-metrics",
            event_name: "purchase",
          }),
        ],
      },
    ]);

    expect(message!.retry).not.toHaveBeenCalled();
    expect(await db.select().from(rollups)).toHaveLength(0);
  });

  it(
    "aggregates a message with more than 100 distinct experiment ids (chunked lookups)",
    async () => {
      const { experimentIds } = await seedBulkExperiments(120);

      const events = experimentIds.map((experimentId, index) =>
        makeEvent(experimentId, {
          unit_id: `bulk-unit-${index}`,
          event_id: `bulk-evt-${index}`,
        }),
      );
      // A repeated id must still be claimed once and skipped on the second row.
      events.push(events[0]!);

      const [message] = await runConsumer([{ events }]);

      expect(message!.retry).not.toHaveBeenCalled();
      expect(await db.select().from(eventDedup)).toHaveLength(120);

      const rows = await db.select().from(rollups);
      expect(rows).toHaveLength(120);
      expect(new Set(rows.map((row) => row.experimentId)).size).toBe(120);
      expect(rows.every((row) => row.numerator === 1)).toBe(true);
    },
    30_000,
  );
});
