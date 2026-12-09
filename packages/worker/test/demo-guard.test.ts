/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { coreConfigFromEnv } from "../src/adapters/core-config";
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
  "metric.delete",
  "token.create",
  "token.revoke",
  "member.disable",
  "member.invite",
  "member.resetPassword",
  "member.update",
  "account.changePassword",
  "trust.set",
  "event.setWebhook",
  "link.create",
  "link.update",
  "link.test",
  "experiment.qj.configure",
] as const;

/** Lifecycle actions the demo walkthrough must be able to perform. */
const ALLOWED_LIFECYCLE_ACTIONS = [
  "experiment.start",
  "experiment.pause",
  "experiment.resume",
  "experiment.conclude",
] as const;

/**
 * What each guarded action answers to the missing-target probe `{ id }` when
 * the guard is off and dispatch is reached: 404 from the domain lookup, 400
 * from input validation. Pinned per action so a regression that turns the
 * call into a 401/500 (or the guard leaking into non-demo mode) cannot pass.
 */
const MISSING_TARGET_STATUS: Record<
  (typeof GUARDED_ACTIONS)[number],
  400 | 404
> = {
  "experiment.delete": 404,
  "layer.delete": 404,
  "link.delete": 404,
  "metric.delete": 404,
  "token.create": 400,
  "token.revoke": 404,
  "member.disable": 404,
  "member.invite": 400,
  "member.resetPassword": 404,
  "member.update": 404,
  "account.changePassword": 400,
  "trust.set": 400,
  "event.setWebhook": 400,
  "link.create": 400,
  "link.update": 404,
  "link.test": 404,
  "experiment.qj.configure": 400,
};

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

interface ToolsCallOutcome {
  isError: boolean;
  text: string;
}

/** Call one MCP tool over the hosted transport with a session cookie. */
async function callTool(
  cookie: string,
  tool: string,
  args: Record<string, unknown>,
  targetEnv: Env = demoEnv,
): Promise<ToolsCallOutcome> {
  const res = await app.request(
    `${BASE}/api/mcp`,
    {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
    },
    targetEnv,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  return {
    isError: body.result?.isError === true,
    text: body.result?.content?.[0]?.text ?? "",
  };
}

describe("isDemoMode", () => {
  it("is true only for the exact DEMO_MODE value", () => {
    expect(isDemoMode(coreConfigFromEnv(testEnv))).toBe(false);
    expect(
      isDemoMode(coreConfigFromEnv({ ...testEnv, DEMO_MODE: "1" } as Env)),
    ).toBe(false);
    expect(
      isDemoMode(coreConfigFromEnv({ ...testEnv, DEMO_MODE: "false" } as Env)),
    ).toBe(false);
    expect(isDemoMode(coreConfigFromEnv(demoEnv))).toBe(true);
  });
});

describe("demoGuard", () => {
  it("is inert when demo mode is off", async () => {
    const { cookie } = await seedUser(DEMO_ADMIN_EMAIL);

    for (const name of GUARDED_ACTIONS) {
      const res = await callAction(name, cookie);
      const body = (await res.json()) as { error?: string };
      // Dispatch was reached: the missing target is a domain/validation answer,
      // not a 401/403/500.
      expect(res.status, name).toBe(MISSING_TARGET_STATUS[name]);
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

describe("demoGuard over the hosted MCP transport", () => {
  it("blocks guarded tools for a demo session", async () => {
    const { cookie } = await seedUser(DEMO_ADMIN_EMAIL);

    // One probe per guarded action reachable from MCP (token.* is sessionOnly
    // and therefore absent from the MCP catalog, so it cannot be addressed).
    const calls = [
      ["experiment_delete", { id: "missing" }],
      ["layer_delete", { id: "missing" }],
      ["link_delete", { id: "missing" }],
      ["metric_delete", { id: "missing" }],
      ["member_disable", { id: "missing" }],
      ["member_invite", { email: "x@example.com", name: "X", role: "viewer" }],
      ["member_resetPassword", { id: "missing" }],
      ["member_update", { id: "missing" }],
      ["trust_set", { action: "layer.create", mode: "auto" }],
      ["event_setWebhook", { id: "missing" }],
      ["link_create", { id: "missing" }],
      ["link_update", { id: "missing" }],
      ["link_test", { id: "missing" }],
      ["experiment_qj_configure", { id: "missing" }],
    ] as const;

    for (const [tool, args] of calls) {
      const outcome = await callTool(cookie, tool, args);
      expect(outcome.isError, tool).toBe(true);
      expect(outcome.text, tool).toBe("error: demo_guarded (HTTP 403)");
    }
  });

  it("still runs lifecycle tools for a demo session", async () => {
    const { cookie } = await seedUser(DEMO_ADMIN_EMAIL);

    const outcome = await callTool(cookie, "experiment_start", {
      id: "missing",
    });
    // The guard let the call through: the missing experiment is a plain domain
    // 404, never demo_guarded.
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toBe("error: not_found (HTTP 404)");
  });
});
