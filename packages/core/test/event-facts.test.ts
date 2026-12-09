import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { dimensionSets, rollupFacts, rollups } from "../src/db/schema";
import { ALL_DIMENSION_SET_ID } from "../src/dimensions";
import { handleEventIngestBatch } from "../src/queues/event-ingest";
import type {
  CoreConfig,
  EventIngestMessage,
  JobQueue,
  PasswordHasher,
  SessionStore,
} from "../src/ports";
import { seedDimensionFixture } from "./support/dimension-fixture";
import { openTestDb } from "./support/sqlite";

const config: CoreConfig = { demoMode: false, secureCookies: false };

const sessions: SessionStore = {
  async get() {
    return null;
  },
  async put() {},
  async delete() {},
};

const passwords: PasswordHasher = {
  async hash() {
    return "unused";
  },
  async verify() {
    return false;
  },
};

function makeQueue(): JobQueue<EventIngestMessage> & {
  sent: EventIngestMessage[];
} {
  const sent: EventIngestMessage[] = [];
  return {
    sent,
    async send(body) {
      sent.push(body);
    },
    async sendBatch(messages) {
      sent.push(...messages.map((message) => message.body));
    },
  };
}

function actionBase(
  db: ReturnType<typeof openTestDb>["db"],
  queue: JobQueue<EventIngestMessage>,
) {
  return { db, sessions, eventsQueue: queue, passwords, config };
}

describe("event facts dual-write", () => {
  it("writes overall rollups and dimension facts, with __unknown__ for missing context", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedDimensionFixture(db);
      await handleEventIngestBatch(db, config, {
        messages: [
          {
            id: "msg-click",
            retry() {},
            body: {
              events: [
                {
                  unit_id: "u-1",
                  experiment_id: fixture.experimentId,
                  variant_id: "treatment",
                  event_name: "click",
                  ts: Date.parse("2026-12-08T10:00:00Z"),
                  context: {
                    device: "mobile",
                    market: "US",
                    category_id: "Digital",
                    intent_types: ["target_finding"],
                  },
                },
                {
                  unit_id: "u-2",
                  experiment_id: fixture.experimentId,
                  variant_id: "control",
                  event_name: "click",
                  ts: Date.parse("2026-12-08T10:00:01Z"),
                },
              ],
            },
          },
        ],
      });

      const overall = await db
        .select()
        .from(rollups)
        .where(eq(rollups.experimentId, fixture.experimentId));
      expect(overall).toHaveLength(2); // one per variant/metric contribution
      const facts = await db
        .select()
        .from(rollupFacts)
        .where(eq(rollupFacts.experimentId, fixture.experimentId));
      // __all__ + dimension set for treatment, __all__ + __unknown__ set for control.
      expect(facts).toHaveLength(4);
      expect(facts.some((row) => row.dimensionSetId === ALL_DIMENSION_SET_ID)).toBe(true);
      expect(facts.some((row) => row.dimensionSetId !== ALL_DIMENSION_SET_ID)).toBe(true);

      const sets = await db.select().from(dimensionSets);
      const setById = new Map(sets.map((row) => [row.id, row]));

      const treatmentFact = facts.find(
        (row) =>
          row.variantKey === fixture.treatmentKey &&
          row.dimensionSetId !== ALL_DIMENSION_SET_ID,
      );
      const controlFact = facts.find(
        (row) =>
          row.variantKey === fixture.controlKey &&
          row.dimensionSetId !== ALL_DIMENSION_SET_ID,
      );
      expect(treatmentFact).toBeDefined();
      expect(controlFact).toBeDefined();

      expect(setById.get(treatmentFact!.dimensionSetId)).toMatchObject({
        device: "mobile",
        market: "us",
        categoryL1: "digital",
        intentType: "target_finding",
      });
      expect(setById.get(controlFact!.dimensionSetId)).toMatchObject({
        device: "__unknown__",
        market: "__unknown__",
        categoryL1: "__unknown__",
        intentType: "__unknown__",
      });

      // Click-only rate contribution: numerator, no exposure, no trigger.
      for (const fact of facts) {
        expect(fact).toMatchObject({
          source: "ingest",
          numerator: 1,
          denominator: 0,
          sumSquares: 0,
          eventCount: 1,
          exposureCount: 0,
          triggeredCount: 0,
        });
      }
    } finally {
      close();
    }
  });

  it("counts exposures and triggers on both __all__ and dimension facts", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedDimensionFixture(db);
      await handleEventIngestBatch(db, config, {
        messages: [
          {
            id: "msg-exposure",
            retry() {},
            body: {
              events: [
                {
                  unit_id: "u-exposure",
                  experiment_id: fixture.experimentId,
                  variant_id: "treatment",
                  event_name: "exposure",
                  ts: Date.parse("2026-12-08T11:00:00Z"),
                  context: {
                    device: "mobile",
                    market: "US",
                    category_id: "Digital",
                    intent_types: ["target_finding"],
                    triggered: true,
                  },
                },
              ],
            },
          },
        ],
      });

      const facts = await db
        .select()
        .from(rollupFacts)
        .where(eq(rollupFacts.experimentId, fixture.experimentId));
      expect(facts).toHaveLength(2);
      expect(facts.some((row) => row.dimensionSetId === ALL_DIMENSION_SET_ID)).toBe(true);
      expect(facts.some((row) => row.dimensionSetId !== ALL_DIMENSION_SET_ID)).toBe(true);

      for (const fact of facts) {
        expect(fact).toMatchObject({
          source: "ingest",
          numerator: 0,
          denominator: 1,
          sumSquares: 0,
          eventCount: 1,
          exposureCount: 1,
          triggeredCount: 1,
        });
      }
    } finally {
      close();
    }
  });

  it("backfills only __all__ facts with zero counters", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedDimensionFixture(db);
      const actor: Actor = {
        type: "user",
        userId: null,
        tenantId: fixture.tenantId,
        role: "experimenter",
        authMethod: "session",
      };
      const batchId = "batch-facts";

      const out = await dispatchAction(
        actionBase(db, makeQueue()),
        actor,
        "event.backfill",
        {
          batch_id: batchId,
          rows: [
            {
              experiment_id: fixture.experimentId,
              variant_key: fixture.controlKey,
              metric_id: fixture.metricId,
              day: "2026-12-08",
              numerator: 10,
              denominator: 100,
            },
          ],
        },
      );

      expect(out).toEqual({ written: 1, invalid: 0, invalid_samples: [] });

      const facts = await db
        .select()
        .from(rollupFacts)
        .where(eq(rollupFacts.experimentId, fixture.experimentId));
      expect(facts).toHaveLength(1);
      expect(facts[0]).toMatchObject({
        dimensionSetId: ALL_DIMENSION_SET_ID,
        source: `backfill:${batchId}`,
        numerator: 10,
        denominator: 100,
        sumSquares: 0,
        eventCount: 0,
        exposureCount: 0,
        triggeredCount: 0,
      });
      expect(facts.filter((row) => row.dimensionSetId !== ALL_DIMENSION_SET_ID)).toHaveLength(0);

      const backfilledRollups = await db
        .select()
        .from(rollups)
        .where(eq(rollups.experimentId, fixture.experimentId));
      expect(backfilledRollups).toHaveLength(1);
    } finally {
      close();
    }
  });

  it("accepts a plain context and rejects a non-object context", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedDimensionFixture(db);
      const actor: Actor = {
        type: "user",
        userId: null,
        tenantId: fixture.tenantId,
        role: "experimenter",
        authMethod: "session",
      };
      const queue = makeQueue();
      const base = actionBase(db, queue);

      const rejected = (await dispatchAction(base, actor, "event.ingest", {
        events: [
          {
            unit_id: "u-bad",
            experiment_id: fixture.experimentId,
            event_name: "click",
            ts: Date.parse("2026-12-08T12:00:00Z"),
            context: ["not", "an", "object"],
          },
        ],
      })) as { accepted: number; invalid_samples: Array<{ reason: string }> };

      expect(rejected.accepted).toBe(0);
      expect(rejected.invalid_samples).toEqual([
        { index: 0, reason: "invalid_context" },
      ]);

      const context = { device: "mobile", market: "US", triggered: true };
      const accepted = (await dispatchAction(base, actor, "event.ingest", {
        events: [
          {
            unit_id: "u-good",
            experiment_id: fixture.experimentId,
            event_name: "click",
            ts: Date.parse("2026-12-08T12:00:01Z"),
            context,
          },
        ],
      })) as { accepted: number };

      expect(accepted.accepted).toBe(1);
      expect(queue.sent).toHaveLength(1);
      expect(queue.sent[0]!.events[0]!.context).toEqual(context);
    } finally {
      close();
    }
  });
});
