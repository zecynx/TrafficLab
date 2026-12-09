import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { auditLogs, layers, tenants } from "../src/db/schema";
import type { EventIngestMessage } from "../src/actions/event";
import type {
  CoreConfig,
  JobQueue,
  PasswordHasher,
  SessionStore,
} from "../src/ports";
import { openTestDb } from "./support/sqlite";

/** In-memory stand-ins: `layer.create` should never touch these ports. */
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

const passwords: PasswordHasher = {
  async hash(password) {
    return `hash:${password}`;
  },
  async verify(hash, password) {
    return hash === `hash:${password}`;
  },
};

const config: CoreConfig = {
  demoMode: false,
  secureCookies: true,
};

function actor(tenantId: string, role: Actor["role"] = "tenant_admin"): Actor {
  return {
    type: "user",
    userId: null,
    tenantId,
    role,
    authMethod: "session",
  };
}

async function seedTenant(db: ReturnType<typeof openTestDb>["db"]): Promise<string> {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "Acme" });
  return tenantId;
}

describe("dispatchAction (port-based ActionContext)", () => {
  it("runs layer.create, persists the layer, and writes an audit row", async () => {
    const { db, close } = openTestDb();
    try {
      const tenantId = await seedTenant(db);
      const base = { db, sessions, eventsQueue, passwords, config };

      const out = (await dispatchAction(
        base,
        actor(tenantId),
        "layer.create",
        { name: "search", description: "x" },
      )) as { id: string; name: string; description: string | null };

      expect(out.id).toEqual(expect.any(String));
      expect(out.name).toBe("search");
      expect(out.description).toBe("x");

      const [row] = await db
        .select()
        .from(layers)
        .where(eq(layers.id, out.id));
      expect(row).toMatchObject({
        tenantId,
        name: "search",
        description: "x",
      });

      const [audit] = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.action, "layer.create"));
      expect(audit).toMatchObject({
        tenantId,
        userId: null,
        entity: "layer",
        entityId: out.id,
      });
      expect(JSON.parse(audit!.detail!)).toEqual({
        input: { name: "search", description: "x" },
      });
    } finally {
      close();
    }
  });

  it("rejects an action the actor's role does not permit with 403", async () => {
    const { db, close } = openTestDb();
    try {
      const tenantId = await seedTenant(db);
      const base = { db, sessions, eventsQueue, passwords, config };

      await expect(
        dispatchAction(base, actor(tenantId, "viewer"), "layer.create", {
          name: "search",
        }),
      ).rejects.toMatchObject({ status: 403, code: "forbidden" });

      expect(await db.select().from(layers)).toEqual([]);
      expect(await db.select().from(auditLogs)).toEqual([]);
    } finally {
      close();
    }
  });

  it("rejects an unknown action with 404 unknown_action", async () => {
    const { db, close } = openTestDb();
    try {
      const base = { db, sessions, eventsQueue, passwords, config };
      await expect(
        dispatchAction(base, actor(crypto.randomUUID()), "nope", {}),
      ).rejects.toMatchObject({ status: 404, code: "unknown_action" });
    } finally {
      close();
    }
  });

  it("rejects invalid input with 400 invalid_params", async () => {
    const { db, close } = openTestDb();
    try {
      const tenantId = await seedTenant(db);
      const base = { db, sessions, eventsQueue, passwords, config };
      await expect(
        dispatchAction(base, actor(tenantId), "layer.create", { name: "" }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    } finally {
      close();
    }
  });
});
