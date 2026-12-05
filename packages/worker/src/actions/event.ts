import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { experiments } from "../db/schema";
import { defineAction, type Permission } from "./types";

/** Any authenticated tenant member (viewer included) may report events. */
const eventIngestPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
};

/** Maximum events accepted in one ingest request. */
export const MAX_EVENTS_PER_REQUEST = 500;

/** Only the first few invalid rows are echoed back to keep responses small. */
const MAX_INVALID_SAMPLES = 3;

/**
 * Pinned event envelope. `variant_id` carries the variant **key** (the field
 * name is kept for SDK compatibility).
 */
export interface EventInput {
  unit_id: string;
  experiment_id: string;
  variant_id?: string;
  config_version?: number;
  event_id?: string;
  event_name: string;
  ts: number;
  props?: Record<string, unknown>;
}

export interface InvalidEventSample {
  /** Zero-based index of the row in the submitted `events` array. */
  index: number;
  reason: string;
}

export interface EventIngestResult {
  accepted: number;
  invalid: number;
  invalid_samples: InvalidEventSample[];
}

/** One queue message carries the whole request's valid rows. */
export interface EventIngestMessage {
  events: EventInput[];
}

/**
 * The batch is intentionally `unknown[]`: invalid rows are tolerated per-row
 * (counted, sampled, dropped) instead of failing the whole request. The zod
 * layer only enforces the batch size envelope.
 */
const inputSchema = z.object({
  events: z.array(z.unknown()).min(1).max(MAX_EVENTS_PER_REQUEST),
});

type IngestInput = z.infer<typeof inputSchema>;

type RowValidation =
  | { ok: true; event: EventInput }
  | { ok: false; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Validate one raw row. Reasons are stable snake_case codes so clients can
 * branch on them; they are not localized.
 */
function validateEvent(value: unknown): RowValidation {
  if (!isPlainObject(value)) {
    return { ok: false, reason: "invalid_event" };
  }

  const {
    unit_id,
    experiment_id,
    variant_id,
    config_version,
    event_id,
    event_name,
    ts,
    props,
  } = value;

  if (!isNonEmptyString(unit_id)) {
    return { ok: false, reason: "missing_unit_id" };
  }
  if (!isNonEmptyString(experiment_id)) {
    return { ok: false, reason: "missing_experiment_id" };
  }
  if (!isNonEmptyString(event_name)) {
    return { ok: false, reason: "missing_event_name" };
  }
  if (typeof ts !== "number" || !Number.isSafeInteger(ts) || ts <= 0) {
    return { ok: false, reason: "invalid_ts" };
  }
  if (variant_id !== undefined && !isNonEmptyString(variant_id)) {
    return { ok: false, reason: "invalid_variant_id" };
  }
  if (
    config_version !== undefined &&
    (typeof config_version !== "number" ||
      !Number.isSafeInteger(config_version) ||
      config_version < 0)
  ) {
    return { ok: false, reason: "invalid_config_version" };
  }
  if (event_id !== undefined && !isNonEmptyString(event_id)) {
    return { ok: false, reason: "invalid_event_id" };
  }
  if (props !== undefined && !isPlainObject(props)) {
    return { ok: false, reason: "invalid_props" };
  }

  // Rebuild from known fields only so unknown keys never reach the consumer.
  return {
    ok: true,
    event: {
      unit_id,
      experiment_id,
      ...(variant_id === undefined ? {} : { variant_id }),
      ...(config_version === undefined ? {} : { config_version }),
      ...(event_id === undefined ? {} : { event_id }),
      event_name,
      ts,
      ...(props === undefined ? {} : { props }),
    },
  };
}

export const ingestEvents = defineAction<IngestInput, EventIngestResult>({
  name: "event.ingest",
  description:
    "Ingest a batch of up to 500 raw product events. Invalid rows are counted and sampled, valid rows are enqueued for aggregation.",
  input: inputSchema,
  permission: eventIngestPermission,
  trustDefault: "auto",
  // High-frequency entry point: never write per-event audit detail.
  audit: { entity: "event", mode: "summary" },
  handler: async (ctx, input) => {
    const validated = input.events.map((raw, index) => ({
      index,
      result: validateEvent(raw),
    }));

    const candidateExperimentIds = [
      ...new Set(
        validated.flatMap((row) =>
          row.result.ok ? [row.result.event.experiment_id] : [],
        ),
      ),
    ];

    const knownExperimentIds = new Set<string>();
    if (candidateExperimentIds.length > 0) {
      const rows = await ctx.db
        .select({ id: experiments.id })
        .from(experiments)
        .where(
          and(
            eq(experiments.tenantId, ctx.actor.tenantId),
            inArray(experiments.id, candidateExperimentIds),
          ),
        );
      for (const row of rows) knownExperimentIds.add(row.id);
    }

    const events: EventInput[] = [];
    const invalidSamples: InvalidEventSample[] = [];
    let invalid = 0;

    const reject = (index: number, reason: string): void => {
      invalid += 1;
      if (invalidSamples.length < MAX_INVALID_SAMPLES) {
        invalidSamples.push({ index, reason });
      }
    };

    for (const { index, result } of validated) {
      if (!result.ok) {
        reject(index, result.reason);
        continue;
      }
      if (!knownExperimentIds.has(result.event.experiment_id)) {
        reject(index, "unknown_experiment");
        continue;
      }
      events.push(result.event);
    }

    // One message per request, carrying every valid row. A fully invalid batch
    // has nothing to aggregate, so it never touches the queue.
    if (events.length > 0) {
      await ctx.eventsQueue.send({ events } satisfies EventIngestMessage);
    }

    return { accepted: events.length, invalid, invalid_samples: invalidSamples };
  },
});
