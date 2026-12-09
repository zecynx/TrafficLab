/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { handleQueue, handleScheduled } from "../src/adapters/cloudflare/entry";
import { buildServices } from "../src/adapters/cloudflare/services";
import { tenants, users } from "../src/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

describe("Cloudflare adapter", () => {
  it("buildServices maps Worker bindings onto the core ports", () => {
    const services = buildServices(testEnv);

    expect(services.db).toBeDefined();
    expect(services.sessions).toBe(testEnv.SESSIONS);
    expect(services.eventsQueue).toBe(testEnv.EVENTS_QUEUE);
    expect(typeof services.passwords.hash).toBe("function");
    expect(typeof services.passwords.verify).toBe("function");
    expect(services.config).toEqual({
      credentialKey: testEnv.CREDENTIAL_KEY,
      demoMode: false,
      demoResetToken: testEnv.DEMO_RESET_TOKEN,
      // The Worker has always emitted `Secure` cookies unconditionally.
      secureCookies: true,
    });
  });

  it("db.unitOfWork inserts a tenant and reports changes", async () => {
    const db = buildServices(testEnv).db;
    const id = crypto.randomUUID();

    await expect(
      db.unitOfWork((tx) => [tx.insert(tenants).values({ id, name: "Adapter" })]),
    ).resolves.toEqual([{ changes: 1 }]);
  });

  it("db.runSql updates and reports changes", async () => {
    const db = buildServices(testEnv).db;
    const userId = crypto.randomUUID();
    await db.insert(users).values({
      id: userId,
      email: `adapter-${userId}@example.com`,
      name: "Before",
      passwordHash: "hash",
    });

    const result = await db.runSql(
      sql`UPDATE users SET name = ${"After"} WHERE id = ${userId}`,
    );
    expect(result).toEqual({ changes: 1 });
  });

  it("config.demoMode follows DEMO_MODE", () => {
    const demoEnv = { ...testEnv, DEMO_MODE: "true" } as Env;
    const nonDemoEnv = { ...testEnv, DEMO_MODE: "1" } as Env;

    expect(buildServices(demoEnv).config.demoMode).toBe(true);
    expect(buildServices(nonDemoEnv).config.demoMode).toBe(false);
  });

  it("uses the demo password hasher only when DEMO_MODE is exactly true", async () => {
    const demo = buildServices({ ...testEnv, DEMO_MODE: "true" } as Env);
    const demoHash = await demo.passwords.hash("demo2026");
    expect(demoHash.startsWith("pbkdf2-sha256$1000$")).toBe(true);
    expect(demo.eventsQueue).toBe(testEnv.EVENTS_QUEUE);

    const nonDemoHash = await buildServices({
      ...testEnv,
      DEMO_MODE: "1",
    } as Env).passwords.hash("secret");
    expect(nonDemoHash.startsWith("$argon2")).toBe(true);
  });

  it("handleScheduled dispatches the demo cron through waitUntil", async () => {
    const pending: Promise<unknown>[] = [];
    const controller = {
      scheduledTime: Date.now(),
      cron: "17 3 * * *",
      noRetry() {},
    } as unknown as ScheduledController;
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    // A non-demo deployment: the demo handler resolves inert but is tracked.
    handleScheduled(controller, testEnv, ctx);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
  });

  it("handleQueue consumes an empty batch", async () => {
    const batch = {
      messages: [],
      queue: "event-ingest",
      retryAll() {},
    } as unknown as MessageBatch;

    await expect(handleQueue(batch, testEnv)).resolves.toBeUndefined();
  });
});
