/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
import { createDb } from "../src/db/client";
import { auditLogs, memberships, tenants, users } from "../src/db/schema";
import {
  DEMO_ADMIN_EMAIL,
  DEMO_EXPERIMENTER_EMAIL,
  isDemoMode,
} from "../src/demo/gate";
import type { Env } from "../src/env";
import { app } from "../src/index";
import { SESSION_COOKIE } from "../src/middleware/auth";

const testEnv = env as unknown as Env;
const demoEnv = { ...testEnv, DEMO_MODE: "true" } as Env;
const db = createDb(testEnv);

const BASE = "https://example.com";

/** The exact pinned destructive list from the plan. */
const GUARDED_ACTIONS = [
  "experiment.delete",
  "layer.delete",
  "link.delete",
  "token.create",
  "token.revoke",
  "member.disable",
  "member.invite",
  "trust.set",
] as const;

/** Lifecycle actions the demo walkthrough must be able to perform. */
const ALLOWED_LIFECYCLE_ACTIONS = [
  "experiment.start",
  "experiment.pause",
  "experiment.resume",
  "experiment.conclude",
] as const;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
});

interface SeededUser {
  userId: string;
  tenantId: string;
  cookie: string;
}

async function seedUser(email: string): Promise<SeededUser> {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "Demo tenant" });

  const userId = crypto.randomUUID();
  await db.insert(users).values({
    id: userId,
    email,
    name: email,
    passwordHash: "not-used-by-session-tests",
  });
  await db.insert(memberships).values({
    id: crypto.randomUUID(),
    userId,
    tenantId,
    role: "tenant_admin",
  });

  const token = await createSession(testEnv.SESSIONS, { userId, tenantId });
  return { userId, tenantId, cookie: `${SESSION_COOKIE}=${token}` };
}

async function callAction(
  name: string,
  cookie: string,
  targetEnv: Env = testEnv,
  body: unknown = { id: "missing" },
): Promise<Response> {
  return app.request(
    `${BASE}/api/actions/${name}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify(body),
    },
    targetEnv,
  );
}

describe("isDemoMode", () => {
  it("is true only for the exact DEMO_MODE value", () => {
    expect(isDemoMode(testEnv)).toBe(false);
    expect(isDemoMode({ ...testEnv, DEMO_MODE: "1" } as Env)).toBe(false);
    expect(isDemoMode({ ...testEnv, DEMO_MODE: "false" } as Env)).toBe(false);
    expect(isDemoMode(demoEnv)).toBe(true);
  });
});

describe("demoGuard", () => {
  it("is inert when demo mode is off", async () => {
    const { cookie } = await seedUser(DEMO_ADMIN_EMAIL);

    for (const name of GUARDED_ACTIONS) {
      const res = await callAction(name, cookie);
      const body = (await res.json()) as { error?: string };
      expect(body.error, name).not.toBe("demo_guarded");
    }
  });

  it("rejects every destructive action for both demo accounts", async () => {
    for (const email of [DEMO_ADMIN_EMAIL, DEMO_EXPERIMENTER_EMAIL]) {
      const { cookie } = await seedUser(email);

      for (const name of GUARDED_ACTIONS) {
        const res = await callAction(name, cookie, demoEnv);
        expect(res.status, `${email} ${name}`).toBe(403);
        expect(await res.json(), `${email} ${name}`).toEqual({
          error: "demo_guarded",
        });
      }
    }
  });

  it("leaves the experiment lifecycle open for demo accounts", async () => {
    const { cookie } = await seedUser(DEMO_ADMIN_EMAIL);

    for (const name of ALLOWED_LIFECYCLE_ACTIONS) {
      const res = await callAction(name, cookie, demoEnv, {
        id: "missing",
        // conclude carries a decision; the missing experiment still stops the
        // call at the domain layer with 404 rather than validation 400.
        decision: { type: "extend", reason: "demo" },
      });
      // The guard let the call reach dispatch; the missing experiment is a
      // domain 404, never demo_guarded.
      expect(res.status, name).toBe(404);
      expect(await res.json(), name).toEqual({ error: "not_found" });
    }
  });

  it("does not restrict non-demo accounts in demo mode", async () => {
    const { cookie } = await seedUser("visitor@example.com");

    const res = await callAction("experiment.delete", cookie, demoEnv);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});
