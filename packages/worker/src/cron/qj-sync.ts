import { and, eq, inArray } from "drizzle-orm";
import { resolveLinkToken } from "../actions/link";
import { CredentialKeyMissingError } from "../crypto/credential";
import { createDb, type DrizzleDb } from "../db/client";
import {
  experimentLinks,
  experiments,
  linkConfigs,
  qjRounds,
  type QjRoundStatus,
} from "../db/schema";
import type { Env } from "../env";
import { QJ_ACTIVE_ROUND_STATUSES } from "../links/orchestrate";
import {
  QjClientError,
  qjClient,
  type QjClient,
  type QjMetrics,
  type QjProgress,
} from "../links/qj-client";

/** Keep stored transient-error summaries readable; older context is truncated. */
const ERROR_SUMMARY_LIMIT = 500;

interface ActiveRound {
  id: string;
  qjRoundId: string | null;
  status: QjRoundStatus;
  error: string | null;
  tenantId: string;
  linkId: string | null;
  endpoint: string | null;
}

interface QjSyncStats {
  checked: number;
  done: number;
  failed: number;
  rating: number;
  retried: number;
  /** Progress polls that failed at the network layer (QJ unreachable). */
  progressNetworkErrors: number;
}

function emptyStats(): QjSyncStats {
  return {
    checked: 0,
    done: 0,
    failed: 0,
    rating: 0,
    retried: 0,
    progressNetworkErrors: 0,
  };
}

function summarizeError(error: unknown): string {
  if (error instanceof QjClientError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "unknown error";
}

function isMissingCredentialKey(error: unknown): boolean {
  return (
    error instanceof CredentialKeyMissingError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: string }).name === "CredentialKeyMissingError")
  );
}

function isRoundGone(error: unknown): boolean {
  return (
    error instanceof QjClientError &&
    error.code === "http_error" &&
    error.status === 404
  );
}

function isNetworkError(error: unknown): boolean {
  return error instanceof QjClientError && error.code === "network_error";
}

/**
 * Persist a transient failure without changing the round's state: the row is
 * retried next cycle. A previous sync error is retained in the summary so
 * consecutive failures stay visible instead of being silently overwritten.
 */
function truncateError(summary: string): string {
  return summary.length <= ERROR_SUMMARY_LIMIT
    ? summary
    : `${summary.slice(0, ERROR_SUMMARY_LIMIT - 1)}…`;
}

function retrySummary(previous: string | null, current: string): string {
  const summary = `sync_error: ${current}`;
  const prior = previous?.trim() ?? "";
  const combined = prior.startsWith("sync_error:")
    ? `${summary} (repeated; previous: ${prior})`
    : summary;
  return truncateError(combined);
}

/** Link ids are tenant-scoped in this system; cache under both to be strict. */
function linkKey(row: { tenantId: string; linkId: string }): string {
  return `${row.tenantId}:${row.linkId}`;
}

async function loadActiveRounds(db: DrizzleDb): Promise<ActiveRound[]> {
  return db
    .select({
      id: qjRounds.id,
      qjRoundId: qjRounds.qjRoundId,
      status: qjRounds.status,
      error: qjRounds.error,
      tenantId: experiments.tenantId,
      linkId: experimentLinks.linkId,
      endpoint: linkConfigs.endpoint,
    })
    .from(qjRounds)
    .innerJoin(experiments, eq(qjRounds.experimentId, experiments.id))
    .leftJoin(
      experimentLinks,
      eq(experimentLinks.experimentId, experiments.id),
    )
    // Scope the link to the experiment's tenant: a cross-tenant id must never
    // supply an endpoint or credential.
    .leftJoin(
      linkConfigs,
      and(
        eq(linkConfigs.id, experimentLinks.linkId),
        eq(linkConfigs.tenantId, experiments.tenantId),
      ),
    )
    .where(inArray(qjRounds.status, [...QJ_ACTIVE_ROUND_STATUSES]))
    .orderBy(qjRounds.createdAt, qjRounds.id);
}

async function markFailed(
  db: DrizzleDb,
  row: ActiveRound,
  reason: string,
): Promise<void> {
  await db
    .update(qjRounds)
    .set({ status: "failed", error: truncateError(reason) })
    .where(eq(qjRounds.id, row.id));
}

async function recordRetry(
  db: DrizzleDb,
  row: ActiveRound,
  reason: string,
): Promise<void> {
  await db
    .update(qjRounds)
    .set({ error: retrySummary(row.error, reason) })
    .where(eq(qjRounds.id, row.id));
}

async function markDone(
  db: DrizzleDb,
  row: ActiveRound,
  metrics: QjMetrics,
): Promise<void> {
  await db
    .update(qjRounds)
    .set({
      status: "done",
      metrics: metrics as Record<string, unknown>,
      error: null,
    })
    .where(eq(qjRounds.id, row.id));
}

async function confirmRating(
  db: DrizzleDb,
  row: ActiveRound,
): Promise<void> {
  if (row.status === "rating" && row.error === null) {
    return;
  }
  await db
    .update(qjRounds)
    .set({ status: "rating", error: null })
    .where(eq(qjRounds.id, row.id));
}

/**
 * Resolve every link token used by this sweep up front, tenant-scoped. A missing
 * credential key skips the whole cycle (environment outage); per-link failures
 * are returned so their rows fail closed instead of wedging the launch guard.
 */
async function resolveTokens(
  db: DrizzleDb,
  rows: ActiveRound[],
): Promise<
  | { kind: "ok"; tokens: Map<string, string>; errors: Map<string, string> }
  | { kind: "skip_sweep"; reason: string }
> {
  const links = new Map<string, { linkId: string; tenantId: string }>();
  for (const row of rows) {
    if (row.linkId !== null && row.endpoint !== null) {
      links.set(linkKey({ tenantId: row.tenantId, linkId: row.linkId }), {
        linkId: row.linkId,
        tenantId: row.tenantId,
      });
    }
  }

  const tokens = new Map<string, string>();
  const errors = new Map<string, string>();
  for (const [key, link] of links) {
    try {
      const token = await resolveLinkToken(db, link.linkId, link.tenantId);
      if (token === null) {
        errors.set(key, "QueryJudge link has no token");
      } else {
        tokens.set(key, token);
      }
    } catch (error) {
      if (isMissingCredentialKey(error)) {
        // Environment-wide outage: do not fail every tracked round for it.
        return {
          kind: "skip_sweep",
          reason: "CREDENTIAL_KEY is not configured; skipped sweep",
        };
      }
      errors.set(
        key,
        `QueryJudge link token could not be resolved: ${summarizeError(error)}`,
      );
    }
  }

  return { kind: "ok", tokens, errors };
}

/**
 * Poll QueryJudge for one tracked round and advance it:
 *
 * - `done` → pull metrics, persist them, mark the row done
 * - `rating` → confirm the row as rating (creating → rating) and clear stale errors
 * - `404` → the round was deleted; mark the row failed so it cannot wedge launches
 * - network/other transient errors → leave the row non-terminal and retry next cycle
 */
async function syncRound(
  db: DrizzleDb,
  client: QjClient,
  row: ActiveRound,
  stats: QjSyncStats,
): Promise<void> {
  if (row.qjRoundId === null) {
    await markFailed(
      db,
      row,
      "QueryJudge round id is missing; cannot poll progress",
    );
    stats.failed += 1;
    return;
  }

  const roundPath = encodeURIComponent(row.qjRoundId);
  stats.checked += 1;

  let progress: QjProgress;
  try {
    progress = await client.get<QjProgress>(
      `/api/rounds/${roundPath}/progress`,
    );
  } catch (error) {
    if (isRoundGone(error)) {
      await markFailed(db, row, `round deleted: ${summarizeError(error)}`);
      stats.failed += 1;
      return;
    }
    await recordRetry(db, row, summarizeError(error));
    stats.retried += 1;
    if (isNetworkError(error)) stats.progressNetworkErrors += 1;
    return;
  }

  // Responses are untrusted JSON; a malformed body is retried, never stored.
  const progressStatus = (progress as { status?: unknown } | null)?.status;
  if (typeof progressStatus !== "string") {
    await recordRetry(db, row, "invalid progress response");
    stats.retried += 1;
    return;
  }

  if (progressStatus === "done") {
    let metrics: QjMetrics;
    try {
      metrics = await client.get<QjMetrics>(
        `/api/rounds/${roundPath}/metrics`,
      );
    } catch (error) {
      if (isRoundGone(error)) {
        await markFailed(db, row, `round deleted: ${summarizeError(error)}`);
        stats.failed += 1;
        return;
      }
      await recordRetry(db, row, summarizeError(error));
      stats.retried += 1;
      return;
    }

    if (metrics === null || typeof metrics !== "object" || Array.isArray(metrics)) {
      await recordRetry(db, row, "invalid metrics response");
      stats.retried += 1;
      return;
    }

    await markDone(db, row, metrics);
    stats.done += 1;
    return;
  }

  if (progressStatus === "failed") {
    await markFailed(db, row, "QueryJudge round reported status: failed");
    stats.failed += 1;
    return;
  }

  if (progressStatus === "rating") {
    await confirmRating(db, row);
    stats.rating += 1;
    return;
  }

  // Any other status is still in flight; keep the row as-is for a later cycle.
}

/**
 * Half-hourly cron: advance QueryJudge round tracking and pull metrics once a
 * round finishes.
 *
 * The sweep is self-healing: deleted rounds (404) become `failed` rows, while
 * transient QJ outages leave rows non-terminal with an error summary for the
 * next cycle. If QueryJudge is unreachable for every polled round, the whole
 * cycle is logged as skipped instead of thrashing each row.
 */
export async function handleQjSync(env: Env): Promise<void> {
  const db = createDb(env);
  const stats = emptyStats();

  try {
    const rows = await loadActiveRounds(db);
    if (rows.length === 0) {
      console.log("qj-sync: no active rounds");
      return;
    }

    const resolved = await resolveTokens(db, rows);
    if (resolved.kind === "skip_sweep") {
      console.log(`qj-sync: ${resolved.reason}`);
      return;
    }

    const clients = new Map<string, QjClient>();
    for (const row of rows) {
      if (row.linkId === null || row.endpoint === null) {
        await markFailed(db, row, "QueryJudge link is not configured");
        stats.failed += 1;
        continue;
      }

      const key = linkKey({ tenantId: row.tenantId, linkId: row.linkId });
      const tokenError = resolved.errors.get(key);
      if (tokenError !== undefined) {
        await markFailed(db, row, tokenError);
        stats.failed += 1;
        continue;
      }

      const token = resolved.tokens.get(key);
      if (token === undefined) {
        await markFailed(db, row, "QueryJudge link has no token");
        stats.failed += 1;
        continue;
      }

      let client = clients.get(key);
      if (client === undefined) {
        client = qjClient(row.endpoint, token);
        clients.set(key, client);
      }

      await syncRound(db, client, row, stats);
    }

    if (
      stats.checked > 0 &&
      stats.progressNetworkErrors === stats.checked
    ) {
      console.log(
        "qj-sync: QueryJudge unreachable; skipped sweep and will retry next cycle",
        stats,
      );
    }

    console.log("qj-sync: completed", stats);
  } catch (error) {
    // A failed sweep must not take down the cron dispatcher; tracked rows stay
    // put and are retried on the next tick.
    console.error("qj-sync: sweep failed; skipping cycle", summarizeError(error));
  }
}
