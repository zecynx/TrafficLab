import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { experiments, layers, memberships, tenants, users } from "../src/db/schema";
import type {
  CoreConfig,
  EventIngestMessage,
  JobQueue,
  PasswordHasher,
  SessionStore,
} from "../src/ports";
import { openTestDb } from "./support/sqlite";

/** In-memory stand-ins: these actions should never touch them. */
const sessions: SessionStore = {
  async get() {
    return null;
  },
  async put() {},
  async delete() {},
};

const eventsQueue: JobQueue<EventIngestMessage> = {
  async send() {},
  async sendBatch() {},
};

const config: CoreConfig = {
  demoMode: false,
  secureCookies: true,
};

function admin(tenantId: string, userId: string | null = null): Actor {
  return {
    type: "user",
    userId,
    tenantId,
    role: "tenant_admin",
    authMethod: "session",
  };
}

async function seedTenant(db: ReturnType<typeof openTestDb>["db"]): Promise<string> {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "Acme" });
  return tenantId;
}

describe("action DB/password ports", () => {
  it("layer.delete maps a zero-change guarded delete to 409 when in use and 404 when absent", async () => {
    const { db, close } = openTestDb();
    try {
      const tenantId = await seedTenant(db);
      const layerId = crypto.randomUUID();
      await db.insert(layers).values({
        id: layerId,
        tenantId,
        name: "search",
        salt: "0123456789abcdef",
      });
      await db.insert(experiments).values({
        id: crypto.randomUUID(),
        tenantId,
        layerId,
        name: "checkout",
        rangeStart: 0,
        rangeEnd: 5000,
        createdBy: "seed",
      });

      const base = { db, sessions, eventsQueue, passwords: fakePasswords().hasher, config };
      const actor = admin(tenantId);

      // The guarded DELETE succeeds only when the layer has no experiments, so
      // here it deletes zero rows. The handler must read `changes` (not a
      // driver-specific `meta.changes`) and distinguish 409 from 404 with the
      // follow-up read: the layer still exists, so it is in use.
      await expect(
        dispatchAction(base, actor, "layer.delete", { id: layerId }),
      ).rejects.toMatchObject({ status: 409, code: "layer_in_use" });

      await db.delete(experiments).where(eq(experiments.layerId, layerId));

      // Now the same guarded DELETE changes one row.
      await expect(
        dispatchAction(base, actor, "layer.delete", { id: layerId }),
      ).resolves.toEqual({ ok: true });

      const remaining = await db
        .select({ id: layers.id })
        .from(layers)
        .where(eq(layers.id, layerId));
      expect(remaining).toEqual([]);

      // Zero changes again, but this time the follow-up read finds no layer,
      // so the same zero-change signal maps to 404 instead of 409.
      await expect(
        dispatchAction(base, actor, "layer.delete", { id: layerId }),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
    } finally {
      close();
    }
  });

  it("member.resetPassword calls the PasswordHasher port and persists its hash", async () => {
    const { db, close } = openTestDb();
    try {
      const tenantId = await seedTenant(db);
      const userId = crypto.randomUUID();
      await db.insert(users).values({
        id: userId,
        email: "member@example.com",
        name: "Member",
        passwordHash: "old-hash",
      });
      await db.insert(memberships).values({
        id: crypto.randomUUID(),
        userId,
        tenantId,
        role: "viewer",
      });

      const { hasher, hash } = fakePasswords();
      const base = { db, sessions, eventsQueue, passwords: hasher, config };

      const out = (await dispatchAction(
        base,
        admin(tenantId, crypto.randomUUID()),
        "member.resetPassword",
        { id: userId },
      )) as { initialPassword: string };

      expect(hash).toHaveBeenCalledTimes(1);
      expect(hash).toHaveBeenCalledWith(out.initialPassword);

      const [row] = await db
        .select({ passwordHash: users.passwordHash, sessionVersion: users.sessionVersion })
        .from(users)
        .where(eq(users.id, userId));
      expect(row).toEqual({
        passwordHash: `hashed:${out.initialPassword}`,
        sessionVersion: 1,
      });
    } finally {
      close();
    }
  });
});

/** A spy PasswordHasher that records every hash input. */
function fakePasswords(): {
  hasher: PasswordHasher;
  hash: ReturnType<typeof vi.fn<(password: string) => Promise<string>>>;
} {
  const hash = vi.fn(async (password: string) => `hashed:${password}`);
  return {
    hash,
    hasher: {
      hash,
      async verify(stored, password) {
        return stored === `hashed:${password}`;
      },
    },
  };
}
