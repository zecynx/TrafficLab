import { eq, inArray, sql } from "drizzle-orm";
import type { EventInput, EventIngestMessage } from "../actions/event";
import { bucketFor } from "../bucketing/hash";
import {
  resolveBucket,
  type ResolvableExperiment,
  type ResolvableVariant,
} from "../bucketing/resolve";
import type { Database } from "../db/database";
import {
  ALL_DIMENSION_SET_ID,
  dimensionSetId,
  ensureAllDimensionSet,
  ensureDimensionSets,
  extractDimensionValues,
  writeRollupFacts,
  type DimensionValues,
  type RollupFactContribution,
} from "../dimensions";
import {
  eventWebhooks,
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  rollups,
  variants,
  type ExperimentStatus,
  type MetricAggregation,
  type UnallocatedMode,
} from "../db/schema";
import type { CoreConfig } from "../config";

/**
 * Queue consumer for `event-ingest`.
 *
 * Pipeline per event (pinned by the M3 plan):
 *   1. `event_id` present -> INSERT-first-wins into `event_dedup`; a delivery
 *      whose id is already taken is skipped instead of double-counted.
 *   2. Attribution: a `variant_id` matching one of the experiment's variant
 *      keys is used as-is; otherwise hash the unit against the layer salt and
 *      resolve against the experiment's *live running* config.
 *   3. Aggregate into `rollups` for every metric attached to the experiment:
 *      rate/count = matching-event count / denominator-event count, mean =
 *      numeric-value sum / numeric-row count.
 *
 * A normal return acknowledges the message; any thrown error (e.g. D1 down) is
 * systemic, so the message is retried. Business rejections (unknown
 * experiment, no metrics, no resolvable variant) are counted as skipped and
 * acknowledged.
 */

/** Rows written by this consumer. Backfill uses `backfill:<batch_id>`. */
export const INGEST_SOURCE = "ingest";

/** D1 permits at most 100 bound parameters per statement. */
const DEDUP_ROWS_PER_STATEMENT = 50;
const ROLLUPS_PER_STATEMENT = 10;

/**
 * Maximum ids per `IN (...)` lookup. 90 ids keeps the query safely under the
 * 100-bound-parameter limit, mirroring `resolveKnownIds` in
 * `actions/event.ts`.
 */
const MAX_LOOKUP_IDS = 90;

/** The platform-neutral subset of a queue message the consumer needs. */
export interface IngestMessage {
  id: string;
  body: unknown;
  retry(): void;
}

/** The platform-neutral subset of a queue batch the consumer needs. */
export interface IngestBatch {
  messages: readonly IngestMessage[];
}

const DEFAULT_DENOMINATOR_EVENT = "exposure";
const DEFAULT_VALUE_PATH = "value";

interface LoadedMetric {
  id: string;
  eventName: string;
  aggregation: MetricAggregation;
  denominatorEvent: string | null;
  valuePath: string | null;
}

interface LoadedExperiment {
  id: string;
  tenantId: string;
  name: string;
  layerId: string;
  salt: string;
  status: ExperimentStatus;
  rangeStart: number;
  rangeEnd: number;
  unallocated: UnallocatedMode;
  variants: ResolvableVariant[];
  metrics: LoadedMetric[];
}

interface Contribution {
  experimentId: string;
  variantKey: string;
  metricId: string;
  day: string;
  numerator: number;
  denominator: number;
  /** Sum of squared values; only `mean` metrics populate it. */
  sumSquares: number;
}

interface MessageStats {
  events: number;
  aggregated: number;
  skipped: number;
  duplicates: number;
}

interface BatchStats extends MessageStats {
  messages: number;
  failed: number;
}

/** Webhook deliveries give up after this long. */
const WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * Forward freshly aggregated events to the tenant's configured webhook.
 *
 * This is **best-effort** delivery. It runs after the dedup claim and after
 * rollups are written, and every failure (lookup, network, timeout, non-2xx)
 * is caught and only logged. It must never throw: the caller's queue retry
 * re-delivers the message, but the events are already claimed in
 * `event_dedup`, so they would be skipped and the webhook would still never
 * arrive. Idempotency is therefore the receiver's concern — duplicate
 * `event_id`s are not guaranteed to be suppressed across re-deliveries, and a
 * non-2xx response is not retried.
 */
export async function forwardWebhook(
  db: Database,
  tenantId: string,
  events: EventInput[],
): Promise<void> {
  if (events.length === 0) return;

  try {
    const [hook] = await db
      .select({ url: eventWebhooks.url })
      .from(eventWebhooks)
      .where(eq(eventWebhooks.tenantId, tenantId))
      .limit(1);

    // No config (or export disabled) -> nothing to deliver.
    if (hook === undefined) return;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const response = await fetch(hook.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(events),
        signal: controller.signal,
      });

      if (!response.ok) {
        console.error("event-ingest: webhook delivery failed", {
          tenantId,
          status: response.status,
        });
      }
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    console.error("event-ingest: webhook delivery error", {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** `YYYY-MM-DD` in UTC; `null` when the timestamp has no usable day. */
function utcDay(ts: number): string | null {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return null;
  const day = date.toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

/**
 * Claim every event id in one message. `INSERT OR IGNORE` plus `RETURNING`
 * tells us which ids this delivery won: the returned set is exactly the rows
 * that may be aggregated. Rows already claimed by an earlier delivery never
 * come back, which is the dedup guarantee.
 *
 * Consequence: a claimed id is not aggregated again within the 7-day dedup
 * window, even if this delivery later fails (D1 error, timeout, dropped
 * invocation). Ids that were not claimed — including ids in chunks after a
 * mid-claim failure — and events without an `event_id` are still processed on
 * retry. Once every id in a message is claimed, a retry cannot re-aggregate
 * those rows, so the pipeline is **at-most-once after claim**, not
 * at-least-once.
 */
async function claimEventIds(
  db: Database,
  eventIds: string[],
): Promise<Set<string>> {
  const claimed = new Set<string>();

  for (
    let offset = 0;
    offset < eventIds.length;
    offset += DEDUP_ROWS_PER_STATEMENT
  ) {
    const chunk = eventIds.slice(offset, offset + DEDUP_ROWS_PER_STATEMENT);
    // One bound value per row; the alias keeps the placeholder count explicit.
    const values = sql.join(
      chunk.map((id) => sql`(${id})`),
      sql`, `,
    );
    const rows = await db.allSql<{ event_id: string }>(
      sql`INSERT OR IGNORE INTO event_dedup (event_id) VALUES ${values} RETURNING event_id`,
    );

    for (const row of rows) claimed.add(row.event_id);
  }

  return claimed;
}

/**
 * Run an `IN (...)` lookup in chunks of at most `MAX_LOOKUP_IDS` so a batch
 * with hundreds of distinct ids never exceeds D1's bound-parameter limit.
 * The caller supplies the query so table/column typing stays concrete.
 */
async function loadInChunks<T>(
  ids: readonly string[],
  query: (chunk: string[]) => Promise<T[]>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset < ids.length; offset += MAX_LOOKUP_IDS) {
    rows.push(...(await query(ids.slice(offset, offset + MAX_LOOKUP_IDS))));
  }
  return rows;
}

/** Load experiment, layer, variant, and attached-metric config in three reads. */
async function loadExperiments(
  db: Database,
  experimentIds: string[],
): Promise<Map<string, LoadedExperiment>> {
  const loaded = new Map<string, LoadedExperiment>();
  if (experimentIds.length === 0) return loaded;

  const experimentRows = await loadInChunks(experimentIds, (ids) =>
    db
      .select({
        id: experiments.id,
        tenantId: experiments.tenantId,
        name: experiments.name,
        layerId: experiments.layerId,
        salt: layers.salt,
        status: experiments.status,
        rangeStart: experiments.rangeStart,
        rangeEnd: experiments.rangeEnd,
        unallocated: experiments.unallocated,
      })
      .from(experiments)
      .innerJoin(layers, eq(layers.id, experiments.layerId))
      .where(inArray(experiments.id, ids))
      .orderBy(experiments.id),
  );

  if (experimentRows.length === 0) return loaded;

  const foundIds = experimentRows.map((row) => row.id);

  const variantRows = await loadInChunks(foundIds, (ids) =>
    db
      .select({
        experimentId: variants.experimentId,
        key: variants.key,
        subStart: variants.subStart,
        subEnd: variants.subEnd,
        payload: variants.payload,
        isControl: variants.isControl,
      })
      .from(variants)
      .where(inArray(variants.experimentId, ids))
      .orderBy(variants.subStart, variants.id),
  );

  const metricRows = await loadInChunks(foundIds, (ids) =>
    db
      .select({
        experimentId: experimentMetrics.experimentId,
        id: metricDefinitions.id,
        eventName: metricDefinitions.eventName,
        aggregation: metricDefinitions.aggregation,
        denominatorEvent: metricDefinitions.denominatorEvent,
        valuePath: metricDefinitions.valuePath,
      })
      .from(experimentMetrics)
      .innerJoin(
        metricDefinitions,
        eq(metricDefinitions.id, experimentMetrics.metricId),
      )
      .where(inArray(experimentMetrics.experimentId, ids))
      .orderBy(experimentMetrics.experimentId, metricDefinitions.id),
  );

  for (const row of experimentRows) {
    loaded.set(row.id, { ...row, variants: [], metrics: [] });
  }
  for (const row of variantRows) {
    loaded.get(row.experimentId)?.variants.push({
      key: row.key,
      subStart: row.subStart,
      subEnd: row.subEnd,
      payload: row.payload,
      isControl: row.isControl,
    });
  }
  for (const row of metricRows) {
    loaded.get(row.experimentId)?.metrics.push({
      id: row.id,
      eventName: row.eventName,
      aggregation: row.aggregation,
      denominatorEvent: row.denominatorEvent,
      valuePath: row.valuePath,
    });
  }

  return loaded;
}

/**
 * The variant key an event belongs to:
 *   - a matching `variant_id` (variant key) wins verbatim;
 *   - otherwise resolve against the experiment's live config, which only
 *     participates while `running` (hence the skip for non-running rows);
 *   - `null` -> the row cannot be attributed and is skipped.
 */
async function resolveVariantKey(
  experiment: LoadedExperiment,
  event: EventInput,
): Promise<string | null> {
  if (event.variant_id !== undefined) {
    const matched = experiment.variants.find(
      (variant) => variant.key === event.variant_id,
    );
    if (matched !== undefined) return matched.key;
  }

  if (experiment.status !== "running") return null;

  const resolvable: ResolvableExperiment = {
    id: experiment.id,
    name: experiment.name,
    status: experiment.status,
    rangeStart: experiment.rangeStart,
    rangeEnd: experiment.rangeEnd,
    unallocated: experiment.unallocated,
    configVersion: 0,
  };
  const bucket = await bucketFor(
    event.unit_id,
    experiment.layerId,
    experiment.salt,
  );
  const resolved = resolveBucket(
    bucket,
    [resolvable],
    new Map([[experiment.id, experiment.variants]]),
  );

  return resolved.variant?.key ?? null;
}

/**
 * Add one event's contribution to each attached metric that matches.
 * `source` is constant for ingest; the UPSERT is additive so days accumulate.
 */
async function writeRollups(
  db: Database,
  contributions: Map<string, Contribution>,
): Promise<void> {
  const rows = [...contributions.values()];

  for (
    let offset = 0;
    offset < rows.length;
    offset += ROLLUPS_PER_STATEMENT
  ) {
    const chunk = rows.slice(offset, offset + ROLLUPS_PER_STATEMENT);
    await db
      .insert(rollups)
      .values(
        chunk.map((row) => ({
          id: crypto.randomUUID(),
          experimentId: row.experimentId,
          variantKey: row.variantKey,
          metricId: row.metricId,
          day: row.day,
          source: INGEST_SOURCE,
          numerator: row.numerator,
          denominator: row.denominator,
          sumSquares: row.sumSquares,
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
        // Additive ingest semantics: ON CONFLICT DO UPDATE SET
        // numerator = numerator + excluded.numerator (same for denominator
        // and the mean-metric sum_squares accumulator).
        set: {
          numerator: sql`${rollups.numerator} + excluded.numerator`,
          denominator: sql`${rollups.denominator} + excluded.denominator`,
          sumSquares: sql`${rollups.sumSquares} + excluded.sum_squares`,
        },
      });
  }
}

async function processMessage(
  db: Database,
  body: unknown,
): Promise<MessageStats> {
  const stats: MessageStats = {
    events: 0,
    aggregated: 0,
    skipped: 0,
    duplicates: 0,
  };

  if (
    typeof body !== "object" ||
    body === null ||
    !Array.isArray((body as { events?: unknown }).events)
  ) {
    // A malformed body will never become valid on retry: drop it.
    console.error("event-ingest: dropping malformed queue message body");
    return stats;
  }

  const received = (body as EventIngestMessage).events;
  stats.events = received.length;
  // Defensive: a malformed row must not poison the whole message.
  const events = received.filter(
    (event): event is EventInput =>
      typeof event === "object" && event !== null,
  );
  stats.skipped = received.length - events.length;

  const eventIds = events.flatMap((event) =>
    typeof event.event_id === "string" && event.event_id.length > 0
      ? [event.event_id]
      : [],
  );
  const claimed = await claimEventIds(db, eventIds);

  const experimentIds = [
    ...new Set(
      events
        .map((event) => event.experiment_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const experimentsById = await loadExperiments(db, experimentIds);

  const contributions = new Map<string, Contribution>();
  const factContributions = new Map<string, RollupFactContribution>();
  const dimensionValuesToEnsure: DimensionValues[] = [];
  const eventsByTenant = new Map<string, EventInput[]>();

  const addFact = (
    experimentId: string,
    variantKey: string,
    metricId: string,
    day: string,
    dimensionSetIdKey: string,
    numerator: number,
    denominator: number,
    sumSquares: number,
    triggered: boolean,
  ): void => {
    const key = `${experimentId}\u0000${variantKey}\u0000${metricId}\u0000${day}\u0000${INGEST_SOURCE}\u0000${dimensionSetIdKey}`;
    const eventCount = 1;
    const exposureCount = denominator > 0 ? 1 : 0;
    const triggeredCount = triggered ? 1 : 0;
    const current = factContributions.get(key);
    if (current === undefined) {
      factContributions.set(key, {
        experimentId,
        variantKey,
        metricId,
        day,
        source: INGEST_SOURCE,
        dimensionSetId: dimensionSetIdKey,
        numerator,
        denominator,
        sumSquares,
        eventCount,
        exposureCount,
        triggeredCount,
      });
      return;
    }
    current.numerator += numerator;
    current.denominator += denominator;
    current.sumSquares += sumSquares;
    current.eventCount += eventCount;
    current.exposureCount += exposureCount;
    current.triggeredCount += triggeredCount;
  };

  const addContribution = (
    experimentId: string,
    variantKey: string,
    metricId: string,
    day: string,
    numerator: number,
    denominator: number,
    sumSquares: number,
    triggered: boolean,
    eventDimensionSetId: string,
  ): void => {
    const key = `${experimentId}\u0000${variantKey}\u0000${metricId}\u0000${day}`;
    const current = contributions.get(key);
    if (current === undefined) {
      contributions.set(key, {
        experimentId,
        variantKey,
        metricId,
        day,
        numerator,
        denominator,
        sumSquares,
      });
    } else {
      current.numerator += numerator;
      current.denominator += denominator;
      current.sumSquares += sumSquares;
    }

    // Mirror every rollup contribution into the overall slice and the event's
    // dimension slice. Counters are per contribution, so a skipped metric
    // (the caller's `continue`) never reaches either map.
    for (const dimensionSet of [ALL_DIMENSION_SET_ID, eventDimensionSetId]) {
      addFact(
        experimentId,
        variantKey,
        metricId,
        day,
        dimensionSet,
        numerator,
        denominator,
        sumSquares,
        triggered,
      );
    }
  };

  for (const event of events) {
    const eventId =
      typeof event.event_id === "string" && event.event_id.length > 0
        ? event.event_id
        : undefined;

    if (eventId !== undefined) {
      if (!claimed.has(eventId)) {
        stats.duplicates += 1;
        continue;
      }
      // Duplicate ids inside one message: the first occurrence wins.
      claimed.delete(eventId);
    }

    const experiment = experimentsById.get(event.experiment_id);
    if (experiment === undefined) {
      stats.skipped += 1;
      continue;
    }

    const tenantEvents = eventsByTenant.get(experiment.tenantId) ?? [];
    tenantEvents.push(event);
    eventsByTenant.set(experiment.tenantId, tenantEvents);

    if (experiment.metrics.length === 0) {
      stats.skipped += 1;
      continue;
    }

    const variantKey = await resolveVariantKey(experiment, event);
    if (variantKey === null) {
      stats.skipped += 1;
      continue;
    }

    const day = utcDay(event.ts);
    if (day === null) {
      stats.skipped += 1;
      continue;
    }

    // Once per event, not once per metric: the dimension tuple and its hash
    // are shared by every contribution this event produces.
    const dimensionValues = extractDimensionValues({
      context: event.context,
      props: event.props,
    });
    const eventDimensionSetId = await dimensionSetId(dimensionValues);
    const triggered = event.context?.triggered === true;

    let contributed = false;

    for (const metric of experiment.metrics) {
      if (metric.aggregation === "mean") {
        if (event.event_name !== metric.eventName) continue;
        const value =
          event.props?.[metric.valuePath ?? DEFAULT_VALUE_PATH];
        if (typeof value !== "number") continue;
        addContribution(
          experiment.id,
          variantKey,
          metric.id,
          day,
          value,
          1,
          value * value,
          triggered,
          eventDimensionSetId,
        );
        contributed = true;
        continue;
      }

      // rate and count share the same double-accumulator shape: matching
      // events feed the numerator, denominator events feed the denominator.
      const numeratorEvent = event.event_name === metric.eventName;
      const denominatorEvent =
        event.event_name ===
        (metric.denominatorEvent ?? DEFAULT_DENOMINATOR_EVENT);
      if (!numeratorEvent && !denominatorEvent) continue;

      addContribution(
        experiment.id,
        variantKey,
        metric.id,
        day,
        numeratorEvent ? 1 : 0,
        denominatorEvent ? 1 : 0,
        0,
        triggered,
        eventDimensionSetId,
      );
      contributed = true;
    }

    if (contributed) {
      stats.aggregated += 1;
      dimensionValuesToEnsure.push(dimensionValues);
    } else {
      stats.skipped += 1;
    }
  }

  await writeRollups(db, contributions);

  if (factContributions.size > 0) {
    await ensureAllDimensionSet(db);
    await ensureDimensionSets(db, dimensionValuesToEnsure);
    await writeRollupFacts(db, [...factContributions.values()], "add");
  }

  // Task 7 delivers raw events per tenant; the empty hook must never be able
  // to affect the rollups above.
  for (const [tenantId, tenantEvents] of eventsByTenant) {
    await forwardWebhook(db, tenantId, tenantEvents);
  }

  return stats;
}

export async function handleEventIngestBatch(
  db: Database,
  config: CoreConfig,
  batch: IngestBatch,
): Promise<void> {
  const totals: BatchStats = {
    messages: 0,
    failed: 0,
    events: 0,
    aggregated: 0,
    skipped: 0,
    duplicates: 0,
  };

  for (const message of batch.messages) {
    totals.messages += 1;
    try {
      const stats = await processMessage(db, message.body);
      totals.events += stats.events;
      totals.aggregated += stats.aggregated;
      totals.skipped += stats.skipped;
      totals.duplicates += stats.duplicates;
    } catch (error) {
      totals.failed += 1;
      console.error("event-ingest: message failed, scheduling retry", {
        messageId: message.id,
        error: error instanceof Error ? error.message : String(error),
      });
      message.retry();
    }
  }

  console.log("event-ingest: batch consumed", totals);
}
