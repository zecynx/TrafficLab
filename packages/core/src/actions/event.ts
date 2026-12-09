import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/database";
import {
  eventWebhooks,
  experiments,
  metricDefinitions,
  rollups,
} from "../db/schema";
import {
  ALL_DIMENSION_SET_ID,
  ensureAllDimensionSet,
  writeRollupFacts,
} from "../dimensions";
import type { EventIngestMessage, EventInput } from "../ports";
import { defineAction, type Permission } from "./types";

export type { EventIngestMessage, EventInput } from "../ports";

/** Any authenticated tenant member (viewer included) may report events. */
const eventIngestPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter", "viewer"],
};

/** Maximum events accepted in one ingest request. */
export const MAX_EVENTS_PER_REQUEST = 500;

/**
 * Cloudflare Queues rejects a message body over 128 KiB. The producer
 * estimates the exact wire size (JSON serialized UTF-8 bytes) before sending
 * so an oversized batch is reported as invalid rows instead of failing the
 * whole request.
 */
export const MAX_QUEUE_MESSAGE_BYTES = 128 * 1024;

/** Only the first few invalid rows are echoed back to keep responses small. */
const MAX_INVALID_SAMPLES = 3;

/**
 * Maximum ids per `IN (...)` lookup. D1 allows at most 100 bound parameters
 * per statement; 90 ids + the tenant id stays safely under that even if the
 * query grows an extra predicate.
 */
const MAX_LOOKUP_IDS = 90;

/**
 * Resolve which candidate ids exist for this tenant, chunking the `IN (...)`
 * list so a large batch never exceeds D1's 100-bound-parameter limit. The
 * caller supplies the tenant-scoped query so the table/column typing stays
 * concrete.
 */
async function resolveKnownIds(
  candidateIds: readonly string[],
  query: (ids: string[]) => Promise<Array<{ id: string }>>,
): Promise<Set<string>> {
  const known = new Set<string>();
  for (let offset = 0; offset < candidateIds.length; offset += MAX_LOOKUP_IDS) {
    const rows = await query(
      candidateIds.slice(offset, offset + MAX_LOOKUP_IDS),
    );
    for (const row of rows) known.add(row.id);
  }
  return known;
}

/**
 * Pinned event envelope. `variant_id` carries the variant **key** (the field
 * name is kept for SDK compatibility).
 */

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
    context,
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
  if (context !== undefined && !isPlainObject(context)) {
    return { ok: false, reason: "invalid_context" };
  }

  // Rebuild the top-level envelope from known fields. `props` and `context`
  // are forwarded as opaque plain objects in Phase 1; full envelope validation
  // and key allowlisting is Phase 2.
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
      ...(context === undefined ? {} : { context }),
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

    const knownExperimentIds = await resolveKnownIds(
      candidateExperimentIds,
      (ids) =>
        ctx.db
          .select({ id: experiments.id })
          .from(experiments)
          .where(
            and(
              eq(experiments.tenantId, ctx.actor.tenantId),
              inArray(experiments.id, ids),
            ),
          ),
    );

    const validEntries: Array<{ index: number; event: EventInput }> = [];
    const rejected: InvalidEventSample[] = [];

    for (const { index, result } of validated) {
      if (!result.ok) {
        rejected.push({ index, reason: result.reason });
        continue;
      }
      if (!knownExperimentIds.has(result.event.experiment_id)) {
        rejected.push({ index, reason: "unknown_experiment" });
        continue;
      }
      validEntries.push({ index, event: result.event });
    }

    // One message per request, carrying every valid row. A fully invalid batch
    // has nothing to aggregate, so it never touches the queue.
    let accepted = 0;
    if (validEntries.length > 0) {
      const message = {
        events: validEntries.map((entry) => entry.event),
      } satisfies EventIngestMessage;
      const bytes = new TextEncoder().encode(JSON.stringify(message)).byteLength;

      if (bytes > MAX_QUEUE_MESSAGE_BYTES) {
        // The queue would reject the whole message, so keep the request
        // row-level tolerant: every row it carried is counted invalid and the
        // message is never delivered.
        for (const entry of validEntries) {
          rejected.push({ index: entry.index, reason: "message_too_large" });
        }
      } else {
        await ctx.eventsQueue.send(message);
        accepted = validEntries.length;
      }
    }

    rejected.sort((a, b) => a.index - b.index);

    return {
      accepted,
      invalid: rejected.length,
      invalid_samples: rejected.slice(0, MAX_INVALID_SAMPLES),
    };
  },
});

/** Maximum rows accepted in one aggregate backfill request. */
export const MAX_BACKFILL_ROWS = 1000;

/** Maximum `batch_id` length (pinned). */
export const MAX_BATCH_ID_LENGTH = 64;

/** `variant_key` is a free string so historical variants can be backfilled. */
const MAX_VARIANT_KEY_LENGTH = 32;

/** Only the first few invalid rows are echoed back to keep responses small. */
const MAX_BACKFILL_INVALID_SAMPLES = 3;

/** D1 permits at most 100 bound parameters per statement. */
const BACKFILL_ROLLUPS_PER_STATEMENT = 10;

/** Backfill is a write path: admins and experimenters only. */
const eventBackfillPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "experimenter"],
};

/** One pre-aggregated row from an integrator's own event logs. */
export interface BackfillRow {
  experiment_id: string;
  variant_key: string;
  metric_id: string;
  /** UTC day in `YYYY-MM-DD`. */
  day: string;
  numerator: number;
  denominator: number;
  /**
   * Sum of squared values for a `mean` metric. Optional for compatibility with
   * older callers; omitted means 0 (and therefore untestable mean significance
   * rather than a fabricated variance).
   */
  sum_squares?: number;
}

export interface BackfillResult {
  written: number;
  invalid: number;
  invalid_samples: InvalidEventSample[];
}

/**
 * Envelope only: `rows` stays `unknown[]` so one malformed row cannot reject
 * the whole batch. Structural validation happens per row below, matching the
 * `event.ingest` tolerance ruling.
 */
const backfillInputSchema = z.object({
  batch_id: z.string().min(1).max(MAX_BATCH_ID_LENGTH),
  rows: z.array(z.unknown()).min(1).max(MAX_BACKFILL_ROWS),
});

type BackfillInput = z.infer<typeof backfillInputSchema>;

type BackfillRowValidation =
  | { ok: true; row: BackfillRow }
  | { ok: false; reason: string };

function isYyyyMmDd(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  // Rejects calendar-invalid days such as 2024-02-31.
  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

/** Validate one raw backfill row; reasons are stable snake_case codes. */
function validateBackfillRow(value: unknown): BackfillRowValidation {
  if (!isPlainObject(value)) {
    return { ok: false, reason: "invalid_row" };
  }

  const {
    experiment_id,
    variant_key,
    metric_id,
    day,
    numerator,
    denominator,
    sum_squares,
  } = value;

  if (!isNonEmptyString(experiment_id)) {
    return { ok: false, reason: "missing_experiment_id" };
  }
  if (
    typeof variant_key !== "string" ||
    variant_key.length < 1 ||
    variant_key.length > MAX_VARIANT_KEY_LENGTH
  ) {
    return { ok: false, reason: "invalid_variant_key" };
  }
  if (!isNonEmptyString(metric_id)) {
    return { ok: false, reason: "missing_metric_id" };
  }
  if (typeof day !== "string" || !isYyyyMmDd(day)) {
    return { ok: false, reason: "invalid_day" };
  }
  if (typeof numerator !== "number" || !Number.isFinite(numerator)) {
    return { ok: false, reason: "invalid_numerator" };
  }
  if (typeof denominator !== "number" || !Number.isFinite(denominator)) {
    return { ok: false, reason: "invalid_denominator" };
  }
  if (
    sum_squares !== undefined &&
    (typeof sum_squares !== "number" || !Number.isFinite(sum_squares))
  ) {
    return { ok: false, reason: "invalid_sum_squares" };
  }

  return {
    ok: true,
    row: {
      experiment_id,
      variant_key,
      metric_id,
      day,
      numerator,
      denominator,
      sum_squares: sum_squares ?? 0,
    },
  };
}

/**
 * Upsert backfill rows with **overwrite** semantics: re-sending the same
 * `batch_id` replaces the counters instead of accumulating. Ingest rows live
 * under `source = "ingest"`, so the two never collide; the report layer (M4)
 * sums across sources.
 */
async function writeBackfillRollups(
  db: Database,
  source: string,
  rows: BackfillRow[],
): Promise<void> {
  for (
    let offset = 0;
    offset < rows.length;
    offset += BACKFILL_ROLLUPS_PER_STATEMENT
  ) {
    const chunk = rows.slice(offset, offset + BACKFILL_ROLLUPS_PER_STATEMENT);
    await db
      .insert(rollups)
      .values(
        chunk.map((row) => ({
          id: crypto.randomUUID(),
          experimentId: row.experiment_id,
          variantKey: row.variant_key,
          metricId: row.metric_id,
          day: row.day,
          source,
          numerator: row.numerator,
          denominator: row.denominator,
          sumSquares: row.sum_squares ?? 0,
        })),
      )
      .onConflictDoUpdate({
        target: [
          rollups.experimentId,
          rollups.variantKey,
          rollups.metricId,
          rollups.day,
          rollups.source,
        ],
        // Pinned backfill semantics: DO UPDATE SET numerator =
        // excluded.numerator, denominator = excluded.denominator (and the
        // optional mean-metric sum_squares accumulator likewise).
        set: {
          numerator: sql`excluded.numerator`,
          denominator: sql`excluded.denominator`,
          sumSquares: sql`excluded.sum_squares`,
        },
      });
  }
}

export const backfillEvents = defineAction<BackfillInput, BackfillResult>({
  name: "event.backfill",
  description:
    "Re-upload pre-aggregated metric counts for up to 1000 rows under a batch_id. Rows overwrite the same (experiment, variant, metric, day) key for that batch, so recomputing and resending is idempotent. variant_key is a free string (historical variants allowed); unknown or cross-tenant experiments/metrics are counted and sampled without failing the batch.",
  input: backfillInputSchema,
  permission: eventBackfillPermission,
  trustDefault: "auto",
  // High-volume write path: never record the submitted rows in the audit log.
  audit: { entity: "event", mode: "summary" },
  handler: async (ctx, input) => {
    const validated = input.rows.map((raw, index) => ({
      index,
      result: validateBackfillRow(raw),
    }));

    const candidateExperimentIds = [
      ...new Set(
        validated.flatMap((entry) =>
          entry.result.ok ? [entry.result.row.experiment_id] : [],
        ),
      ),
    ];
    const candidateMetricIds = [
      ...new Set(
        validated.flatMap((entry) =>
          entry.result.ok ? [entry.result.row.metric_id] : [],
        ),
      ),
    ];

    const knownExperimentIds = await resolveKnownIds(
      candidateExperimentIds,
      (ids) =>
        ctx.db
          .select({ id: experiments.id })
          .from(experiments)
          .where(
            and(
              eq(experiments.tenantId, ctx.actor.tenantId),
              inArray(experiments.id, ids),
            ),
          ),
    );

    const knownMetricIds = await resolveKnownIds(
      candidateMetricIds,
      (ids) =>
        ctx.db
          .select({ id: metricDefinitions.id })
          .from(metricDefinitions)
          .where(
            and(
              eq(metricDefinitions.tenantId, ctx.actor.tenantId),
              inArray(metricDefinitions.id, ids),
            ),
          ),
    );

    // Coalesce identical rollup keys within the batch: the last row wins,
    // matching sequential overwrite upserts, and counts once as written.
    const contributions = new Map<string, BackfillRow>();
    const invalidSamples: InvalidEventSample[] = [];
    let invalid = 0;

    const reject = (index: number, reason: string): void => {
      invalid += 1;
      if (invalidSamples.length < MAX_BACKFILL_INVALID_SAMPLES) {
        invalidSamples.push({ index, reason });
      }
    };

    for (const { index, result } of validated) {
      if (!result.ok) {
        reject(index, result.reason);
        continue;
      }
      const { row } = result;
      if (!knownExperimentIds.has(row.experiment_id)) {
        reject(index, "unknown_experiment");
        continue;
      }
      if (!knownMetricIds.has(row.metric_id)) {
        reject(index, "unknown_metric");
        continue;
      }
      const key = `${row.experiment_id}\u0000${row.variant_key}\u0000${row.metric_id}\u0000${row.day}`;
      contributions.set(key, row);
    }

    await writeBackfillRollups(
      ctx.db,
      `backfill:${input.batch_id}`,
      [...contributions.values()],
    );

    // Backfill carries no dimensions: mirror the rows into the reserved
    // `__all__` slice only, with zeroed counters, so it is excluded from
    // per-dimension values and from the missing-dimension rate.
    if (contributions.size > 0) {
      await ensureAllDimensionSet(ctx.db);
      const source = `backfill:${input.batch_id}`;
      await writeRollupFacts(
        ctx.db,
        [...contributions.values()].map((row) => ({
          experimentId: row.experiment_id,
          variantKey: row.variant_key,
          metricId: row.metric_id,
          day: row.day,
          source,
          dimensionSetId: ALL_DIMENSION_SET_ID,
          numerator: row.numerator,
          denominator: row.denominator,
          sumSquares: row.sum_squares ?? 0,
          eventCount: 0,
          exposureCount: 0,
          triggeredCount: 0,
        })),
        "overwrite",
      );
    }

    return {
      written: contributions.size,
      invalid,
      invalid_samples: invalidSamples,
    };
  },
});

/** Webhook configuration is tenant-wide, so only admins may read or write it. */
const eventWebhookPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin"],
};

const webhookInputSchema = z.object({ url: z.url().nullable() });

type WebhookInput = z.infer<typeof webhookInputSchema>;

/**
 * Set the tenant's event export webhook. `url: null` disables export by
 * deleting the row; a non-null url upserts in place so re-setting the same
 * tenant never accumulates rows (`tenant_id` is the primary key).
 */
export const setWebhook = defineAction<WebhookInput, { ok: true }>({
  name: "event.setWebhook",
  description:
    "Set or disable (url: null) the current tenant's event export webhook URL.",
  input: webhookInputSchema,
  permission: eventWebhookPermission,
  trustDefault: "confirm",
  // The URL may carry embedded credentials (Slack/Discord-style), so never
  // persist it in audit detail.
  audit: { entity: "event_webhook", mode: "summary" },
  handler: async (ctx, input) => {
    if (input.url === null) {
      await ctx.db
        .delete(eventWebhooks)
        .where(eq(eventWebhooks.tenantId, ctx.actor.tenantId));
      return { ok: true };
    }

    await ctx.db
      .insert(eventWebhooks)
      .values({ tenantId: ctx.actor.tenantId, url: input.url })
      .onConflictDoUpdate({
        target: eventWebhooks.tenantId,
        set: { url: input.url },
      });

    return { ok: true };
  },
});

/** Read the tenant's webhook config; absent means export is disabled. */
export const getWebhook = defineAction({
  name: "event.getWebhook",
  description:
    "Get the current tenant's event export webhook URL (null when disabled).",
  input: z.object({}),
  permission: eventWebhookPermission,
  trustDefault: "auto",
  audit: { entity: "event_webhook", mode: "summary" },
  handler: async (ctx) => {
    const [hook] = await ctx.db
      .select({ url: eventWebhooks.url })
      .from(eventWebhooks)
      .where(eq(eventWebhooks.tenantId, ctx.actor.tenantId))
      .limit(1);

    return { url: hook?.url ?? null };
  },
});
