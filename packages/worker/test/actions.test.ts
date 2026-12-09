/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  defineAction,
  dispatchAction,
  registerAction,
  type Actor,
} from "../src/actions";
import { createDb, type DrizzleDb } from "../src/db/client";
import { actionBase } from "./support/action-base";
import { auditLogs } from "../src/db/schema";

const db = createDb(env as unknown as import("../src/env").Env);
// dispatchAction requires the event queue binding even for unrelated actions.
const eventsQueue = { send: async () => ({}) } as unknown as Queue;
const base = actionBase(db, eventsQueue);

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

// Each dispatch test writes at most one audit row; clear the table between
// tests so the row-count / index assertions below stay deterministic.
beforeEach(async () => {
  await db.delete(auditLogs);
});

const echoInput = z.object({
  note: z.string(),
  password: z.string().optional(),
});

const echoPublic = defineAction({
  name: "echo.public",
  description: "Echo public action",
  input: echoInput,
  permission: { kind: "public" },
  trustDefault: "auto",
  audit: { entity: "test" },
  handler: async (_ctx, input) => input,
});

const echoAdmin = defineAction({
  name: "echo.admin",
  description: "Echo admin-only action",
  input: echoInput,
  permission: { kind: "role", roles: ["tenant_admin"], sessionOnly: true },
  trustDefault: "confirm",
  audit: { entity: "test" },
  handler: async (_ctx, input) => input,
});

const echoSummary = defineAction({
  name: "echo.summary",
  description: "Echo admin action with summary audit",
  input: echoInput,
  permission: { kind: "role", roles: ["tenant_admin"] },
  trustDefault: "auto",
  audit: { entity: "test", mode: "summary" },
  handler: async (_ctx, input) => input,
});

registerAction(echoPublic);
registerAction(echoAdmin);
registerAction(echoSummary);

const adminActor: Actor = {
  type: "user",
  userId: "u-admin",
  tenantId: "t1",
  role: "tenant_admin",
  authMethod: "session",
};

describe("dispatchAction", () => {
  it("unknown action → 404 unknown_action", async () => {
    await expect(dispatchAction(base, adminActor, "nope", {})).rejects.toMatchObject({
      status: 404,
      code: "unknown_action",
    });
  });

  it("invalid input → 400 invalid_params with issues", async () => {
    await expect(
      dispatchAction(base, adminActor, "echo.admin", { wrong: 1 }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });

  it("null role on role action → 401 unauthorized; viewer → 403 forbidden", async () => {
    await expect(
      dispatchAction(base, { ...adminActor, role: null }, "echo.admin", { note: "x" }),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    await expect(
      dispatchAction(base, { ...adminActor, role: "viewer" }, "echo.admin", { note: "x" }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("token actor on sessionOnly action → 403 session_required", async () => {
    await expect(
      dispatchAction(base, { ...adminActor, authMethod: "token" }, "echo.admin", { note: "x" }),
    ).rejects.toMatchObject({ status: 403, code: "session_required" });
  });

  it("success returns handler output and writes redacted audit row", async () => {
    const out = await dispatchAction(base, adminActor, "echo.admin", {
      note: "x",
      password: "secret1",
    });
    expect(out).toEqual({ note: "x", password: "secret1" });

    const rows = await db.select().from(auditLogs);
    expect(rows).toHaveLength(1);

    const row = rows[0]!;
    expect(row.action).toBe("echo.admin");
    expect(row.detail).not.toBeNull();
    expect(row.detail).not.toContain("secret1");
    expect(row.detail).toContain("[redacted]");
  });

  it("summary mode writes audit row without input detail", async () => {
    await dispatchAction(base, adminActor, "echo.summary", {
      note: "x",
      password: "secret1",
    });

    const rows = await db.select().from(auditLogs);
    expect(rows).toHaveLength(1);

    const row = rows[0]!;
    expect(row.action).toBe("echo.summary");
    expect(row.detail).toBeNull();
  });

  it("swallows an audit write failure without failing the dispatch", async () => {
    const failingDb = {
      insert: () => ({ values: () => Promise.reject(new Error("audit write failed")) }),
    } as unknown as DrizzleDb;

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const out = await dispatchAction(
        actionBase(failingDb, eventsQueue),
        adminActor,
        "echo.admin",
        { note: "x" },
      );
      expect(out).toEqual({ note: "x" });
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
