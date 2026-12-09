import BetterSqlite3 from "better-sqlite3";
import type { Services } from "@trafficlab/core/ports";
import { SESSION_TTL_SECONDS } from "@trafficlab/core/auth/session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInProcessQueue, type QueueMessage } from "../src/adapters/queue";
import { createPasswordHasher } from "../src/adapters/passwords";
import { nextRun, startScheduler } from "../src/adapters/scheduler";
import {
  createSessionStore,
  ensureSessionSchema,
} from "../src/adapters/sessions";

function openMemoryDatabase(): BetterSqlite3.Database {
  return new BetterSqlite3(":memory:");
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sqlite session store", () => {
  it("puts, gets, and deletes a session value", async () => {
    const raw = openMemoryDatabase();
    try {
      const store = createSessionStore(raw);
      await store.put("sess:token", JSON.stringify({ userId: "u1" }));

      await expect(store.get("sess:token")).resolves.toBe(
        JSON.stringify({ userId: "u1" }),
      );
      await store.delete("sess:token");
      await expect(store.get("sess:token")).resolves.toBeNull();
      // Deleting an unknown key is a no-op.
      await expect(store.delete("sess:token")).resolves.toBeUndefined();
    } finally {
      raw.close();
    }
  });

  it("uses the 7-day session TTL by default and the requested TTL otherwise", async () => {
    const raw = openMemoryDatabase();
    try {
      const store = createSessionStore(raw);
      const before = Date.now();
      await store.put("sess:default", "value");
      await store.put("sess:short", "value", { expirationTtl: 60 });

      const rows = raw
        .prepare("select token, expires_at from sessions order by token")
        .all() as { token: string; expires_at: number }[];
      expect(rows).toHaveLength(2);

      const defaultRow = rows.find((row) => row.token === "sess:default")!;
      expect(defaultRow.expires_at).toBeGreaterThanOrEqual(
        before + SESSION_TTL_SECONDS * 1000,
      );
      expect(defaultRow.expires_at).toBeLessThanOrEqual(
        Date.now() + SESSION_TTL_SECONDS * 1000,
      );

      const shortRow = rows.find((row) => row.token === "sess:short")!;
      expect(shortRow.expires_at).toBeLessThanOrEqual(Date.now() + 60_000);
    } finally {
      raw.close();
    }
  });

  it("returns null and removes an expired row on get", async () => {
    const raw = openMemoryDatabase();
    try {
      const store = createSessionStore(raw);
      await store.put("sess:expired", "value", { expirationTtl: 60 });
      raw
        .prepare("update sessions set expires_at = ? where token = ?")
        .run(Date.now() - 1, "sess:expired");

      await expect(store.get("sess:expired")).resolves.toBeNull();
      const count = raw
        .prepare("select count(*) as n from sessions where token = ?")
        .get("sess:expired") as { n: number };
      expect(count.n).toBe(0);
    } finally {
      raw.close();
    }
  });

  it("ensureSessionSchema is idempotent", () => {
    const raw = openMemoryDatabase();
    try {
      ensureSessionSchema(raw);
      ensureSessionSchema(raw);
      const row = raw
        .prepare(
          "select count(*) as n from sqlite_master where type = 'table' and name = 'sessions'",
        )
        .get() as { n: number };
      expect(row.n).toBe(1);
    } finally {
      raw.close();
    }
  });
});

interface TestBody {
  n: number;
}

const services = {} as Services;

describe("in-process queue", () => {
  it("retries on the first attempt and settles after the second acks", async () => {
    vi.useFakeTimers();
    const attempts: number[] = [];
    const queue = createInProcessQueue<TestBody>({
      consumer: async (message: QueueMessage<TestBody>) => {
        attempts.push(message.body.n);
        if (attempts.length === 1) {
          message.retry();
        } else {
          message.ack();
        }
      },
      getServices: () => services,
      concurrency: 1,
    });

    const sending = queue.send({ n: 7 });
    await vi.advanceTimersByTimeAsync(0);
    await sending;
    await queue.idle();

    expect(attempts).toEqual([7, 7]);
  });

  it("settles a message exactly once when ack/retry are called repeatedly", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const queue = createInProcessQueue<TestBody>({
      consumer: async (message) => {
        attempts += 1;
        if (attempts === 1) {
          message.retry();
          message.ack();
          message.retry();
        } else {
          message.ack();
          message.retry();
        }
      },
      getServices: () => services,
      concurrency: 1,
    });

    await queue.send({ n: 1 });
    await vi.advanceTimersByTimeAsync(0);
    await queue.idle();

    expect(attempts).toBe(2);
  });

  it("idle waits for accepted work and consumes FIFO with concurrency 1", async () => {
    const order: number[] = [];
    const queue = createInProcessQueue<TestBody>({
      consumer: async (message) => {
        order.push(message.body.n);
        message.ack();
      },
      getServices: () => services,
      concurrency: 1,
    });

    await queue.sendBatch([{ body: { n: 1 } }, { body: { n: 2 } }, { body: { n: 3 } }]);
    await queue.idle();

    expect(order).toEqual([1, 2, 3]);
  });

  it("honours the concurrency limit", async () => {
    let active = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    const queue = createInProcessQueue<TestBody>({
      consumer: (message) =>
        new Promise<void>((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          releases.push(() => {
            active -= 1;
            message.ack();
            resolve();
          });
        }),
      getServices: () => services,
      concurrency: 2,
    });

    const sending = queue.sendBatch([
      { body: { n: 1 } },
      { body: { n: 2 } },
      { body: { n: 3 } },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(peak).toBe(2);
    while (releases.length > 0) {
      releases.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    }
    await sending;
    await queue.idle();

    expect(peak).toBe(2);
  });

  it("drops a message after the bounded retry count instead of spinning", async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let attempts = 0;
    const queue = createInProcessQueue<TestBody>({
      consumer: async (message) => {
        attempts += 1;
        message.retry();
      },
      getServices: () => services,
      concurrency: 1,
    });

    await queue.send({ n: 1 });
    await vi.advanceTimersByTimeAsync(2_000);
    await queue.idle();

    // Default retry delays are [0, 200, 1000]: 1 initial + 3 retries.
    expect(attempts).toBe(4);
    expect(error).toHaveBeenCalled();
  });

  it("reports the total attempts to onFinalFailure when a message is dropped", async () => {
    vi.useFakeTimers();
    const failures: { body: TestBody; attempts: number; error: unknown }[] = [];
    const queue = createInProcessQueue<TestBody>({
      consumer: async (message) => {
        message.retry();
      },
      getServices: () => services,
      concurrency: 1,
      onFinalFailure: (body, attempts, error) => {
        failures.push({ body, attempts, error });
      },
    });

    await queue.send({ n: 9 });
    await vi.advanceTimersByTimeAsync(2_000);
    await queue.idle();

    // 1 initial attempt + 3 retries, all of which requested another retry.
    expect(failures).toEqual([{ body: { n: 9 }, attempts: 4, error: undefined }]);
  });

  it("auto-retries a consumer that throws", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const queue = createInProcessQueue<TestBody>({
      consumer: async (message) => {
        attempts += 1;
        if (attempts === 1) throw new Error("boom");
        message.ack();
      },
      getServices: () => services,
      concurrency: 1,
    });

    await queue.send({ n: 1 });
    await vi.advanceTimersByTimeAsync(0);
    await queue.idle();

    expect(attempts).toBe(2);
  });
});

describe("cron scheduler", () => {
  it("finds the next comma-separated minute in the same hour", () => {
    expect(
      nextRun("13,43 * * * *", new Date("2026-12-08T10:00:00Z")).toISOString(),
    ).toBe("2026-12-08T10:13:00.000Z");
    expect(
      nextRun("13,43 * * * *", new Date("2026-12-08T10:20:00Z")).toISOString(),
    ).toBe("2026-12-08T10:43:00.000Z");
  });

  it("rolls over to the next hour when the minute list is exhausted", () => {
    expect(
      nextRun("13,43 * * * *", new Date("2026-12-08T10:50:00Z")).toISOString(),
    ).toBe("2026-12-08T11:13:00.000Z");
  });

  it("is strictly after the current instant", () => {
    expect(
      nextRun("13,43 * * * *", new Date("2026-12-08T10:13:00.000Z")).toISOString(),
    ).toBe("2026-12-08T10:43:00.000Z");
    expect(
      nextRun("13,43 * * * *", new Date("2026-12-08T10:00:30.000Z")).toISOString(),
    ).toBe("2026-12-08T10:13:00.000Z");
  });

  it("returns the same day for a daily cron still ahead, next day otherwise", () => {
    expect(
      nextRun("37 3 * * *", new Date("2026-12-08T03:00:00Z")).toISOString(),
    ).toBe("2026-12-08T03:37:00.000Z");
    expect(
      nextRun("37 3 * * *", new Date("2026-12-08T10:00:00Z")).toISOString(),
    ).toBe("2026-12-09T03:37:00.000Z");
    expect(
      nextRun("17 3 * * *", new Date("2026-12-08T03:17:00Z")).toISOString(),
    ).toBe("2026-12-09T03:17:00.000Z");
  });

  it("rejects malformed or unsupported expressions", () => {
    expect(() => nextRun("* * * *", new Date())).toThrow();
    expect(() => nextRun("60 * * * *", new Date())).toThrow();
    expect(() => nextRun("* 24 * * *", new Date())).toThrow();
    expect(() => nextRun("abc * * * *", new Date())).toThrow();
    expect(() => nextRun("13,99 * * * *", new Date())).toThrow();
    expect(() => nextRun("13 * 1 * *", new Date())).toThrow();
    expect(() => nextRun("13 * * 2 *", new Date())).toThrow();
    expect(() => nextRun("13 * * * 1", new Date())).toThrow();
  });

  it("arms a timer and stop() clears it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T10:00:00Z"));
    const scheduler = startScheduler({
      db: {} as never,
      config: { demoMode: false, secureCookies: false },
      passwords: { hash: async () => "", verify: async () => false },
    });

    expect(vi.getTimerCount()).toBe(1);
    scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("password hasher", () => {
  it("hashes with argon2id and verifies the correct password", async () => {
    const hasher = createPasswordHasher();
    const hash = await hasher.hash("correct horse battery staple");

    expect(hash.startsWith("$argon2id$")).toBe(true);
    await expect(hasher.verify(hash, "correct horse battery staple")).resolves.toBe(
      true,
    );
    await expect(hasher.verify(hash, "wrong password")).resolves.toBe(false);
  });

  it("uses a fresh 16-byte salt per hash", async () => {
    const hasher = createPasswordHasher();
    const first = await hasher.hash("same password");
    const second = await hasher.hash("same password");

    expect(first).not.toBe(second);
    // Encoded form: $argon2id$v=19$m=65536,t=3,p=1$<salt>$<hash>
    const parts = first.split("$");
    expect(parts[3]).toBe("m=65536,t=3,p=1");
    expect(Buffer.from(parts[4]!, "base64")).toHaveLength(16);
    expect(Buffer.from(parts[5]!, "base64")).toHaveLength(32);
  });
});
