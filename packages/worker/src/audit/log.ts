import type { DrizzleDb } from "../db/client";
import { auditLogs } from "../db/schema";

export interface AuditLogEntry {
  tenantId: string;
  userId: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  detail?: unknown;
}

/**
 * Awaitable audit write. `detail`, when present, is serialized to a JSON
 * string; summary-mode callers pass `null`/omit it to store a SQL NULL.
 */
export async function writeAuditLog(
  db: DrizzleDb,
  entry: AuditLogEntry,
): Promise<void> {
  await db.insert(auditLogs).values({
    id: crypto.randomUUID(),
    tenantId: entry.tenantId,
    userId: entry.userId,
    action: entry.action,
    entity: entry.entity,
    entityId: entry.entityId ?? null,
    detail:
      entry.detail === undefined || entry.detail === null
        ? null
        : JSON.stringify(entry.detail),
  });
}

/**
 * Fire-and-forget audit write for callers outside the dispatch path. Swallows
 * failures (logged to console.error) so an audit outage never breaks the
 * request. `dispatchAction` instead awaits `writeAuditLog` directly.
 */
export function auditLog(db: DrizzleDb, entry: AuditLogEntry): void {
  writeAuditLog(db, entry).catch((error) => {
    console.error("Failed to write audit log", error);
  });
}
