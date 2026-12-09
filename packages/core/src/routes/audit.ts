import { and, desc, eq, gte, lt, lte, or } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { auditLogs } from "../db/schema";
import { requireAuth, requireRole } from "../middleware/auth";
import type { AppEnv } from "../runtime/context";
import { dbFor } from "../runtime/services";
import { zValidator } from "../validation";

/** Fixed page size for the audit log read API. */
const PAGE_SIZE = 50;

const querySchema = z.object({
  action: z.string().trim().min(1).optional(),
  entity: z.string().trim().min(1).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  cursor: z.string().min(1).optional(),
});

interface DecodedCursor {
  createdAtMs: number;
  id: string;
}

/**
 * Cursors encode the last row's `created_at` plus its id. The id is a stable
 * tie-breaker for rows that share a seconds-resolution timestamp.
 */
function encodeCursor(row: { createdAt: Date; id: string }): string {
  const raw = `${row.createdAt.getTime()}:${row.id}`;
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(value: string): DecodedCursor | null {
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const raw = atob(padded);
    const separator = raw.indexOf(":");
    if (separator <= 0) return null;

    const createdAtMs = Number(raw.slice(0, separator));
    const id = raw.slice(separator + 1);
    if (!Number.isFinite(createdAtMs) || id === "") return null;

    return { createdAtMs, id };
  } catch {
    return null;
  }
}

/** Stored detail is JSON written by the dispatch layer; tolerate legacy rows. */
function parseDetail(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export const auditRoutes = new Hono<AppEnv>();

auditRoutes.get(
  "/",
  requireAuth,
  requireRole("tenant_admin"),
  zValidator("query", querySchema),
  async (c) => {
    const actor = c.get("actor");
    if (actor === undefined) return c.json({ error: "unauthorized" }, 401);

    const { action, entity, from, to, cursor } = c.req.valid("query");
    const conditions = [eq(auditLogs.tenantId, actor.tenantId)];

    if (action !== undefined) conditions.push(eq(auditLogs.action, action));
    if (entity !== undefined) conditions.push(eq(auditLogs.entity, entity));
    if (from !== undefined) conditions.push(gte(auditLogs.createdAt, from));
    if (to !== undefined) conditions.push(lte(auditLogs.createdAt, to));

    if (cursor !== undefined) {
      const decoded = decodeCursor(cursor);
      if (decoded === null) {
        return c.json(
          {
            error: "invalid_params",
            issues: [
              {
                code: "custom",
                path: ["cursor"],
                message: "Invalid cursor",
              },
            ],
          },
          400,
        );
      }

      const at = new Date(decoded.createdAtMs);
      const cursorCondition = or(
        lt(auditLogs.createdAt, at),
        and(eq(auditLogs.createdAt, at), lt(auditLogs.id, decoded.id)),
      );
      if (cursorCondition !== undefined) conditions.push(cursorCondition);
    }

    const rows = await dbFor(c)
      .select({
        id: auditLogs.id,
        userId: auditLogs.userId,
        action: auditLogs.action,
        entity: auditLogs.entity,
        entityId: auditLogs.entityId,
        detail: auditLogs.detail,
        createdAt: auditLogs.createdAt,
      })
      .from(auditLogs)
      .where(and(...conditions))
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(PAGE_SIZE + 1);

    const hasMore = rows.length > PAGE_SIZE;
    const pageRows = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
    const last = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && last !== undefined ? encodeCursor(last) : undefined;

    return c.json({
      rows: pageRows.map((row) => ({
        ...row,
        detail: parseDetail(row.detail),
      })),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    });
  },
);
