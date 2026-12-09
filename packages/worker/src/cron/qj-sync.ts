import { and, eq, inArray, isNull } from "drizzle-orm";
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

/**
 * A `creating` row without a QJ round id can be a crash orphan, but it can also
 * be a launch that is still running (the launch inserts the row before its
 * sequential QJ POSTs and writes `qjRoundId` only afterwards). Only heal rows
 * older than this grace window, comfortably above the launch timeout budget of
 * four 10s requests plus overhead.
 */
const SELF_HEAL_GRACE_MS = 15 * 60 * 1000;

/**
 * Consecutive network-level progress failures that stop a sweep. A hung
 * QueryJudge otherwise burns a 10s timeout per tracked row; with ~90 rows that
 * exceeds the 15-minute cron wall limit and leaves later rows unpolled. Three
 * failures (~30s) is enough to call an outage while still allowing transient
 * blips to be retried individually.
 */
const MAX_CONSECUTIVE_NETWORK_ERRORS = 3;

interface ActiveRound {
  id: string;
  qjRoundId: string | null;
  status: QjRoundStatus;
  error: string | null;
  createdAt: Date;
  tenantId: string;
  linkId: string | null;
  endpoint: string | null;
}

/** Outcome of one row's sync, used to drive the outage circuit breaker. */
interface SyncOutcome {
  /** True when a QJ progress request was actually attempted. */
  polled: boolean;
  /** True when that progress request failed at the network layer. */
  networkError: boolean;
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
      createdAt: qjRounds.createdAt,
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
  // Guard on the state observed at load time: a concurrent launch may have
  // advanced the row (creating → rating) while this sweep was polling others.
  const observed = and(
    eq(qjRounds.id, row.id),
    eq(qjRounds.status, row.status),
    row.qjRoundId === null ? isNull(qjRounds.qjRoundId) : undefined,
  );
  await db
    .update(qjRounds)
    .set({ status: "failed", error: truncateError(reason) })
    .where(observed);
}

async function recordRetry(
  db: DrizzleDb,
  row: ActiveRound,
  reason: string,
): Promise<void> {
  await db
    .update(qjRounds)
    .set({ error: retrySummary(row.error, reason) })
    .where(and(eq(qjRounds.id, row.id), eq(qjRounds.status, row.status)));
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
    .where(and(eq(qjRounds.id, row.id), eq(qjRounds.status, row.status)));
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
    .where(and(eq(qjRounds.id, row.id), eq(qjRounds.status, row.status)));
}

/**
 * Resolve every link token used by this sweep up front, tenant-scoped. A missing
 * credential key skips the whole cycle (environment outage); per-link failures
 * are returned so their rows record a retry summary instead of becoming
 * terminal — the QJ round may still be alive and recover once the credential is
 * fixed.
 */
async function resolveTokens(
  db: DrizzleDb,
  credentialKey: string,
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
      const token = await resolveLinkToken(
        db,
        link.linkId,
        credentialKey,
        link.tenantId,
      );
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
): Promise<SyncOutcome> {
  if (row.qjRoundId === null) {
    // The row may belong to a launch that is still running (the launch inserts
    // before its QJ POSTs and writes the round id only afterwards). Do not heal
    // it until it is older than the grace window.
    if (Date.now() - row.createdAt.getTime() < SELF_HEAL_GRACE_MS) {
      return { polled: false, networkError: false };
    }
    await markFailed(
      db,
      row,
      "QueryJudge round id is missing; cannot poll progress",
    );
    stats.failed += 1;
    return { polled: false, networkError: false };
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
      return { polled: true, networkError: false };
    }
    await recordRetry(db, row, summarizeError(error));
    stats.retried += 1;
    const networkError = isNetworkError(error);
    if (networkError) stats.progressNetworkErrors += 1;
    return { polled: true, networkError };
  }

  // Responses are untrusted JSON; a malformed body is retried, never stored.
  const progressStatus = (progress as { status?: unknown } | null)?.status;
  if (typeof progressStatus !== "string") {
    await recordRetry(db, row, "invalid progress response");
    stats.retried += 1;
    return { polled: true, networkError: false };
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
        return { polled: true, networkError: false };
      }
      await recordRetry(db, row, summarizeError(error));
      stats.retried += 1;
      return { polled: true, networkError: false };
    }

    if (metrics === null || typeof metrics !== "object" || Array.isArray(metrics)) {
      await recordRetry(db, row, "invalid metrics response");
      stats.retried += 1;
      return { polled: true, networkError: false };
    }

    await markDone(db, row, metrics);
    stats.done += 1;
    return { polled: true, networkError: false };
  }

  if (progressStatus === "failed") {
    await markFailed(db, row, "QueryJudge round reported status: failed");
    stats.failed += 1;
    return { polled: true, networkError: false };
  }

  if (progressStatus === "rating") {
    await confirmRating(db, row);
    stats.rating += 1;
    return { polled: true, networkError: false };
  }

  // Any other status is still in flight; keep the row as-is for a later cycle.
  return { polled: true, networkError: false };
}

/**
 * Half-hourly cron: advance QueryJudge round tracking and pull metrics once a
 * round finishes.
 *
 * The sweep is self-healing: deleted rounds (404) become `failed` rows, while
 * transient QJ outages leave rows non-terminal with an error summary for the
 * next cycle. After a few consecutive network failures the sweep stops polling
 * (an outage, not flakiness): reached rows keep their retry summary and the
 * remaining rows stay untouched for the next cycle.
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

    const resolved = await resolveTokens(db, env.CREDENTIAL_KEY ?? "", rows);
    if (resolved.kind === "skip_sweep") {
      console.log(`qj-sync: ${resolved.reason}`);
      return;
    }

    const clients = new Map<string, QjClient>();
    let consecutiveNetworkErrors = 0;
    let outageAborted = false;
    for (const [index, row] of rows.entries()) {
      if (row.linkId === null || row.endpoint === null) {
        // The user disabled QJ (or the bound link was deleted). That is an
        // explicit terminal intent: fail in-flight rows instead of wedging
        // every future launch on a permanently non-terminal row.
        await markFailed(db, row, "QueryJudge link is not configured");
        stats.failed += 1;
        continue;
      }

      const key = linkKey({ tenantId: row.tenantId, linkId: row.linkId });
      const tokenError = resolved.errors.get(key);
      if (tokenError !== undefined) {
        // A credential/decrypt failure (e.g. CREDENTIAL_KEY rotated after the
        // ciphertext was written) is not terminal: the QJ round is still alive,
        // so keep the row non-terminal and self-heal once the key is restored.
        // The launch_in_progress guard correctly stays wedged meanwhile.
        await recordRetry(db, row, tokenError);
        stats.retried += 1;
        continue;
      }

      const token = resolved.tokens.get(key);
      if (token === undefined) {
        await recordRetry(db, row, "QueryJudge link token is unavailable");
        stats.retried += 1;
        continue;
      }

      let client = clients.get(key);
      if (client === undefined) {
        client = qjClient(row.endpoint, token);
        clients.set(key, client);
      }

      const outcome = await syncRound(db, client, row, stats);
      if (outcome.polled) {
        consecutiveNetworkErrors = outcome.networkError
          ? consecutiveNetworkErrors + 1
          : 0;
      }

      if (consecutiveNetworkErrors >= MAX_CONSECUTIVE_NETWORK_ERRORS) {
        // QJ is down, not just flaky: stop burning 10s timeouts on the rest of
        // the backlog and leave the remaining rows untouched for the next cycle.
        console.log(
          "qj-sync: QueryJudge unreachable; stopped polling remaining rounds and will retry next cycle",
          { ...stats, remaining: rows.length - index - 1 },
        );
        outageAborted = true;
        break;
      }
    }

    if (
      !outageAborted &&
      stats.checked > 0 &&
      stats.progressNetworkErrors === stats.checked
    ) {
      console.log(
        "qj-sync: QueryJudge unreachable; no round poll succeeded and will retry next cycle",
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
