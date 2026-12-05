/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleScheduledCleanup } from "../src/cron/cleanup";
import { createDb } from "../src/db/client";
import { auditLogs, eventDedup } from "../src/db/schema";
import worker from "../src/index";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const EIGHT_DAYS_SECONDS = 8 * 24 * 60 * 60;

const CLEANUP_ACTION = "system.dedup_cleanup";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(eventDedup);
  await db.delete(auditLogs);
});

/** Insert `count` dedup rows that are already past the 7-day retention. */
async function insertExpiredRows(count: number): Promise<void> {
  const statement = testEnv.DB.prepare(
    "INSERT INTO event_dedup (event_id, created_at) VALUES (?, unixepoch() - ?)",
  );

  // D1 allows at most 100 bound parameters per statement; one id per row here.
  for (let start = 0; start < count; start += 100) {
    const size = Math.min(100, count - start);
    await testEnv.DB.batch(
      Array.from({ length: size }, (_, index) =>
        statement.bind(`expired-${start + index}`, EIGHT_DAYS_SECONDS),
      ),
    );
  }
}

/**
 * The audit write is awaited inside cleanup, so the row is already committed
 * when `handleScheduledCleanup` resolves; no polling needed.
 */
async function cleanupAudit() {
  const rows = await db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.action, CLEANUP_ACTION));
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe("scheduled dedup cleanup", () => {
  it("deletes rows older than 7 days and keeps fresh rows", async () => {
    const now = Date.now();
    await db.insert(eventDedup).values([
      { eventId: "old", createdAt: new Date(now - 8 * DAY_MS) },
      { eventId: "fresh", createdAt: new Date(now - HOUR_MS) },
    ]);

    await handleScheduledCleanup(testEnv);

    const remaining = await db.select().from(eventDedup);
    expect(remaining.map((row) => row.eventId)).toEqual(["fresh"]);

    const audit = await cleanupAudit();
    expect(audit.userId).toBeNull();
    expect(audit.tenantId).toBe("system");
    expect(audit.entity).toBe("event_dedup");
    expect(JSON.parse(audit.detail!)).toEqual({ deleted: 1 });
  });

  it("deletes in chunks until no expired rows remain", async () => {
    await insertExpiredRows(501);
    await db.insert(eventDedup).values({ eventId: "fresh" });

    await handleScheduledCleanup(testEnv);

    const remaining = await db.select().from(eventDedup);
    expect(remaining.map((row) => row.eventId)).toEqual(["fresh"]);

    const audit = await cleanupAudit();
    expect(JSON.parse(audit.detail!)).toEqual({ deleted: 501 });
  });

  it("runs through the worker's scheduled handler via waitUntil", async () => {
    await db.insert(eventDedup).values({
      eventId: "old",
      createdAt: new Date(Date.now() - 8 * DAY_MS),
    });

    const pending: Promise<unknown>[] = [];
    const controller = {
      scheduledTime: Date.now(),
      cron: "37 3 * * *",
      noRetry() {},
    } as unknown as ScheduledController;
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    worker.scheduled(controller, testEnv, ctx);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    expect(await db.select().from(eventDedup)).toHaveLength(0);

    // The audit row is part of the tracked promise, so it is durable as soon
    // as waitUntil's promise settles.
    const audit = await cleanupAudit();
    expect(JSON.parse(audit.detail!)).toEqual({ deleted: 1 });
  });
});
