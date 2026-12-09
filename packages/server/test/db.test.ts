import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { memberships, tenants, users } from "@trafficlab/core/db/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrateDatabase, openDatabase } from "../src/db/sqlite";

let workDir: string;
let databasePath: string;

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "trafficlab-server-db-"));
  // Nested path proves openDatabase creates missing parent directories.
  databasePath = path.join(workDir, "data", "trafficlab.db");
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

function tableNames(raw: ReturnType<typeof openDatabase>["raw"]): string[] {
  return raw
    .prepare(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name != '__drizzle_migrations' order by name",
    )
    .all()
    .map((row) => (row as { name: string }).name);
}

describe("sqlite database port", () => {
  it("applies the shared core migrations and exposes 23 tables", () => {
    const { raw, db } = openDatabase(databasePath);

    try {
      migrateDatabase(db);

      const names = tableNames(raw);
      expect(names).toHaveLength(23);
      expect(names).toEqual(
        expect.arrayContaining(["tenants", "users", "memberships", "experiments"]),
      );
      expect(raw.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(raw.pragma("foreign_keys", { simple: true })).toBe(1);
    } finally {
      raw.close();
    }
  });

  it("runs unitOfWork statements in order and reports changes", async () => {
    const { raw, db } = openDatabase(databasePath);

    try {
      migrateDatabase(db);

      const results = await db.unitOfWork((tx) => [
        tx.insert(tenants).values({ id: "tenant-1", name: "Acme" }),
        tx.insert(users).values({
          id: "user-1",
          email: "ada@example.com",
          name: "Ada",
          passwordHash: "hash",
        }),
        tx.insert(memberships).values({
          id: "membership-1",
          userId: "user-1",
          tenantId: "tenant-1",
          role: "tenant_admin",
        }),
      ]);

      expect(results).toEqual([{ changes: 1 }, { changes: 1 }, { changes: 1 }]);
      expect(await db.unitOfWork(() => [])).toEqual([]);
    } finally {
      raw.close();
    }
  });

  it("reads and writes raw SQL through runSql and allSql", async () => {
    const { raw, db } = openDatabase(databasePath);

    try {
      migrateDatabase(db);
      await db.unitOfWork((tx) => [
        tx.insert(users).values({
          id: "user-1",
          email: "ada@example.com",
          name: "Ada",
          passwordHash: "hash",
        }),
      ]);

      await expect(
        db.runSql(sql`update users set name = ${"Ada Lovelace"} where id = ${"user-1"}`),
      ).resolves.toEqual({ changes: 1 });

      const rows = await db.allSql<{ name: string }>(
        sql`select name from users where id = ${"user-1"}`,
      );
      expect(rows).toEqual([{ name: "Ada Lovelace" }]);
    } finally {
      raw.close();
    }
  });

  it("persists committed data across close and reopen", async () => {
    const first = openDatabase(databasePath);
    migrateDatabase(first.db);
    await first.db.unitOfWork((tx) => [
      tx.insert(tenants).values({ id: "tenant-1", name: "Acme" }),
      tx.insert(users).values({
        id: "user-1",
        email: "ada@example.com",
        name: "Ada",
        passwordHash: "hash",
      }),
    ]);
    first.raw.close();

    const second = openDatabase(databasePath);
    try {
      const rows = await second.db.allSql<{ name: string }>(
        sql`select name from users where id = ${"user-1"}`,
      );
      expect(rows).toEqual([{ name: "Ada" }]);
      expect(tableNames(second.raw)).toHaveLength(23);
    } finally {
      second.raw.close();
    }
  });

  it("rolls back the whole unitOfWork when a statement fails", async () => {
    const { raw, db } = openDatabase(databasePath);

    try {
      migrateDatabase(db);
      await db.unitOfWork((tx) => [
        tx.insert(tenants).values({ id: "tenant-1", name: "Acme" }),
      ]);

      await expect(
        db.unitOfWork((tx) => [
          tx.insert(tenants).values({ id: "tenant-2", name: "Rolled Back" }),
          // Missing user violates the foreign key, aborting the transaction.
          tx.insert(memberships).values({
            id: "membership-1",
            userId: "missing-user",
            tenantId: "tenant-1",
            role: "viewer",
          }),
        ]),
      ).rejects.toThrow();

      const rows = await db.allSql<{ id: string }>(
        sql`select id from tenants where id = ${"tenant-2"}`,
      );
      expect(rows).toEqual([]);
    } finally {
      raw.close();
    }
  });
});
