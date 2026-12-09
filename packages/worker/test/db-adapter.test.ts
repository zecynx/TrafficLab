/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, applyD1Migrations } from "cloudflare:test";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client";
import { memberships, tenants, users } from "../src/db/schema";
import type { Env } from "../src/env";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

function openDb() {
  return createDb(env as unknown as Env);
}

describe("D1 Database adapter", () => {
  it("runs a unit of work in statement order and reports changes", async () => {
    const db = openDb();
    const tenantId = crypto.randomUUID();
    const userId = crypto.randomUUID();

    const results = await db.unitOfWork((tx) => [
      tx.insert(tenants).values({ id: tenantId, name: "Adapter" }),
      tx.insert(users).values({
        id: userId,
        email: "adapter-uow@example.com",
        name: "Adapter UoW",
        passwordHash: "hash",
      }),
      tx.insert(memberships).values({
        id: crypto.randomUUID(),
        userId,
        tenantId,
        role: "viewer",
      }),
    ]);

    expect(results).toEqual([{ changes: 1 }, { changes: 1 }, { changes: 1 }]);

    const rows = await db.allSql<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM memberships WHERE user_id = ${userId}`,
    );
    expect(rows[0]?.n).toBe(1);
  });

  it("returns [] for an empty unit of work", async () => {
    const db = openDb();
    await expect(db.unitOfWork(() => [])).resolves.toEqual([]);
  });

  it("runs a raw update and reads the new value back", async () => {
    const db = openDb();
    const userId = crypto.randomUUID();
    await db.insert(users).values({
      id: userId,
      email: "adapter-raw@example.com",
      name: "Before",
      passwordHash: "hash",
    });

    const result = await db.runSql(
      sql`UPDATE users SET name = ${"After"} WHERE id = ${userId}`,
    );
    expect(result).toEqual({ changes: 1 });

    const rows = await db.allSql<{ name: string }>(
      sql`SELECT name FROM users WHERE id = ${userId}`,
    );
    expect(rows).toEqual([{ name: "After" }]);
  });

  it("rolls back every statement when one statement in the unit of work fails", async () => {
    const db = openDb();
    const tenantId = crypto.randomUUID();
    const userId = crypto.randomUUID();

    await expect(
      db.unitOfWork((tx) => [
        tx.insert(tenants).values({ id: tenantId, name: "Rollback" }),
        tx.insert(users).values({
          id: userId,
          email: "adapter-rollback@example.com",
          name: "Rollback",
          passwordHash: "hash",
        }),
        tx.insert(memberships).values({
          id: crypto.randomUUID(),
          userId,
          tenantId,
          role: "viewer",
        }),
        // Duplicate (user, tenant) violates the unique index.
        tx.insert(memberships).values({
          id: crypto.randomUUID(),
          userId,
          tenantId,
          role: "experimenter",
        }),
      ]),
    ).rejects.toThrow();

    const tenantsLeft = await db.allSql<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM tenants WHERE id = ${tenantId}`,
    );
    const usersLeft = await db.allSql<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM users WHERE id = ${userId}`,
    );
    expect(tenantsLeft[0]?.n).toBe(0);
    expect(usersLeft[0]?.n).toBe(0);
  });
});
