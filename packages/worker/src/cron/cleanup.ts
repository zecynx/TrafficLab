import type { Actor } from "../actions/types";
import { writeAuditLog } from "../audit/log";
import { createDb } from "../db/client";
import type { Env } from "../env";

/** Dedup rows are kept for 7 days; the daily cron deletes anything older. */
export const DEDUP_RETENTION_SECONDS = 7 * 24 * 60 * 60;

/**
 * Delete at most this many expired rows per statement (one chunk). A single
 * unbounded DELETE can run past D1's statement timeout on a large table, so
 * the cron drains the backlog chunk by chunk until a short chunk is returned.
 */
const DELETE_BATCH_SIZE = 500;

/**
 * System-owned audit rows live outside any tenant. `audit_logs` has no foreign
 * key on `tenant_id`, so this sentinel is safe and keeps tenant log queries
 * from mixing in platform maintenance rows.
 */
const SYSTEM_TENANT_ID = "system";

const SYSTEM_ACTOR = {
  type: "system",
  userId: null,
  tenantId: SYSTEM_TENANT_ID,
  role: null,
  authMethod: "system",
} as const satisfies Actor;

const CLEANUP_ACTION = "system.dedup_cleanup";
const CLEANUP_ENTITY = "event_dedup";

/** Delete one 500-row chunk of expired dedup rows; returns rows removed. */
async function deleteExpiredChunk(env: Env): Promise<number> {
  const result = await env.DB.prepare(
    `DELETE FROM event_dedup
      WHERE event_id IN (
        SELECT event_id
          FROM event_dedup
         WHERE created_at < unixepoch() - ?
         LIMIT ?
      )`,
  )
    .bind(DEDUP_RETENTION_SECONDS, DELETE_BATCH_SIZE)
    .run();

  return result.meta.changes ?? 0;
}

/**
 * Daily cron: reclaim `event_dedup` rows older than the 7-day retention window,
 * then record a system audit entry with the number of rows deleted.
 *
 * Deletion is chunked to avoid D1 statement timeouts. The audit write is
 * best-effort: failures are swallowed (and logged) so an audit outage cannot
 * fail the cleanup. It is awaited so the row is durable before the tracked
 * `waitUntil` promise resolves; a fire-and-forget insert could be torn down
 * with the invocation while still in flight.
 */
export async function handleScheduledCleanup(env: Env): Promise<void> {
  let deleted = 0;

  for (;;) {
    const chunk = await deleteExpiredChunk(env);
    deleted += chunk;

    // A short (or empty) chunk means the expired backlog is drained.
    if (chunk < DELETE_BATCH_SIZE) break;
  }

  try {
    await writeAuditLog(createDb(env), {
      tenantId: SYSTEM_ACTOR.tenantId,
      userId: SYSTEM_ACTOR.userId,
      action: CLEANUP_ACTION,
      entity: CLEANUP_ENTITY,
      detail: { deleted },
    });
  } catch (error) {
    // Best-effort: an audit outage must never fail the cleanup.
    console.error("Failed to write dedup cleanup audit log", error);
  }
}
