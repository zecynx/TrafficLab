/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, applyD1Migrations } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client";
import { auditLogs, memberships, tenants, users } from "../src/db/schema";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

describe("schema constraints", () => {
  it("rejects duplicate email", async () => {
    const db = createDb(env as unknown as import("../src/env").Env);
    const row = { id: crypto.randomUUID(), email: "a@x.com", name: "A", passwordHash: "h" };
    await db.insert(users).values(row);
    await expect(
      db.insert(users).values({ ...row, id: crypto.randomUUID() }),
    ).rejects.toThrow();
  });

  it("rejects duplicate (user, tenant) membership", async () => {
    const db = createDb(env as unknown as import("../src/env").Env);
    const tenantId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await db.insert(tenants).values({ id: tenantId, name: "T" });
    await db.insert(users).values({
      id: userId,
      email: "member@x.com",
      name: "M",
      passwordHash: "h",
    });
    const row = { id: crypto.randomUUID(), userId, tenantId, role: "viewer" as const };
    await db.insert(memberships).values(row);
    await expect(
      db.insert(memberships).values({ ...row, id: crypto.randomUUID() }),
    ).rejects.toThrow();
  });

  it("audit_logs survive user deletion", async () => {
    const db = createDb(env as unknown as import("../src/env").Env);
    const tenantId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const auditId = crypto.randomUUID();
    await db.insert(tenants).values({ id: tenantId, name: "T" });
    await db.insert(users).values({
      id: userId,
      email: "audit@x.com",
      name: "A",
      passwordHash: "h",
    });
    await db.insert(auditLogs).values({
      id: auditId,
      tenantId,
      userId,
      action: "user.delete",
      entity: "user",
      entityId: userId,
    });

    await db.delete(users).where(eq(users.id, userId));

    const remaining = await db.select().from(auditLogs).where(eq(auditLogs.id, auditId));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.userId).toBe(userId);
  });
});
