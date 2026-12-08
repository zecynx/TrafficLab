/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  SESSION_RENEWAL_INTERVAL_MS,
  SESSION_TTL_SECONDS,
  createSession,
  destroySession,
  readSession,
  readSessionWithRenewal,
} from "../src/auth/session";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

describe("session", () => {
  it("create → read roundtrip", async () => {
    const token = await createSession(env.SESSIONS, { userId: "u1", tenantId: "t1" });
    const s = await readSession(env.SESSIONS, token);
    expect(s?.userId).toBe("u1");
    expect(s?.tenantId).toBe("t1");
    expect(s?.sessionVersion).toBe(0);
  });

  it("stores an explicit session version", async () => {
    const token = await createSession(env.SESSIONS, {
      userId: "u1",
      tenantId: "t1",
      sessionVersion: 3,
    });
    expect((await readSession(env.SESSIONS, token))?.sessionVersion).toBe(3);
  });

  it("reads a legacy session without sessionVersion as version 0", async () => {
    const token = await createSession(env.SESSIONS, { userId: "u1", tenantId: "t1" });
    // Sessions written before user versioning have no `sessionVersion` field.
    await env.SESSIONS.put(
      `sess:${token}`,
      JSON.stringify({ userId: "u1", tenantId: "t1", lastRenewedAt: 0 }),
      { expirationTtl: SESSION_TTL_SECONDS },
    );

    const session = await readSession(env.SESSIONS, token);
    expect(session?.sessionVersion).toBe(0);

    const renewed = await readSessionWithRenewal(env.SESSIONS, token);
    expect(renewed?.session.sessionVersion).toBe(0);
  });

  it("pins the TTL contract and issues 64-hex tokens", async () => {
    expect(SESSION_TTL_SECONDS).toBe(604_800);
    expect(SESSION_RENEWAL_INTERVAL_MS).toBe(3_600_000);
    const token = await createSession(env.SESSIONS, { userId: "u0", tenantId: "t0" });
    expect(token).toMatch(/^[0-9a-f]{64}$/);
  });

  it("read unknown token returns null", async () => {
    expect(await readSession(env.SESSIONS, "nope")).toBeNull();
  });

  it("renewal is throttled within an hour", async () => {
    const token = await createSession(env.SESSIONS, { userId: "u1", tenantId: "t1" });
    const a = await readSessionWithRenewal(env.SESSIONS, token);
    const b = await readSessionWithRenewal(env.SESSIONS, token);
    expect(a?.renewed).toBe(true);
    expect(b?.renewed).toBe(false); // 节流：1h 内不重复写
    expect(b?.session.lastRenewedAt).toBe(a?.session.lastRenewedAt);
  });

  it("destroy removes the session", async () => {
    const token = await createSession(env.SESSIONS, { userId: "u1", tenantId: "t1" });
    await destroySession(env.SESSIONS, token);
    expect(await readSession(env.SESSIONS, token)).toBeNull();
    expect(await readSessionWithRenewal(env.SESSIONS, token)).toBeNull();
  });

  it("stores JSON at sess:<token> with a 7 day TTL", async () => {
    const before = Date.now();
    const token = await createSession(env.SESSIONS, { userId: "u2", tenantId: "t2" });

    const raw = await env.SESSIONS.get(`sess:${token}`, "json");
    expect(raw).toMatchObject({ userId: "u2", tenantId: "t2" });
    expect(typeof (raw as { lastRenewedAt: unknown }).lastRenewedAt).toBe("number");

    const listed = await env.SESSIONS.list({ prefix: `sess:${token}` });
    expect(listed.keys).toHaveLength(1);
    expect(listed.keys[0]?.name).toBe(`sess:${token}`);
    const expiration = listed.keys[0]?.expiration;
    expect(expiration).toBeTypeOf("number");
    expect(Math.abs(expiration! - (before / 1000 + SESSION_TTL_SECONDS))).toBeLessThan(60);
  });

  it("renews once the throttle interval has elapsed", async () => {
    const token = await createSession(env.SESSIONS, { userId: "u3", tenantId: "t3" });
    const stale = {
      userId: "u3",
      tenantId: "t3",
      lastRenewedAt: Date.now() - SESSION_RENEWAL_INTERVAL_MS - 1,
    };
    await env.SESSIONS.put(`sess:${token}`, JSON.stringify(stale), {
      expirationTtl: SESSION_TTL_SECONDS,
    });

    const before = Date.now();
    const result = await readSessionWithRenewal(env.SESSIONS, token);
    expect(result?.renewed).toBe(true);
    expect(result?.session.lastRenewedAt).toBeGreaterThanOrEqual(before);

    const stored = await readSession(env.SESSIONS, token);
    expect(stored?.lastRenewedAt).toBe(result?.session.lastRenewedAt);
  });

  it("returns the session when the renewal write fails (best-effort)", async () => {
    const token = await createSession(env.SESSIONS, { userId: "u4", tenantId: "t4" });
    await env.SESSIONS.put(
      `sess:${token}`,
      JSON.stringify({ userId: "u4", tenantId: "t4", lastRenewedAt: 0 }),
      { expirationTtl: SESSION_TTL_SECONDS },
    );

    const failingKv = {
      get: (key: string) => env.SESSIONS.get(key),
      put: () => Promise.reject(new Error("KV write failed")),
    } as unknown as KVNamespace;

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await readSessionWithRenewal(failingKv, token);
      expect(result?.session.userId).toBe("u4");
      expect(result?.session.lastRenewedAt).toBe(0);
      expect(result?.renewed).toBe(false);
      expect(errorSpy).toHaveBeenCalledOnce();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
