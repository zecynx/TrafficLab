import { afterAll, describe, expect, it } from "vitest";
import type {
  CoreConfig,
  EventIngestMessage,
  JobQueue,
  PasswordHasher,
  Services,
  SessionStore,
} from "../src/ports";
import { createApp } from "../src/runtime/app";
import { openTestDb } from "./support/sqlite";

const { db, close } = openTestDb();

afterAll(() => {
  close();
});

/** In-memory stand-ins; the app surface tests never read a session. */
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
  async hash() {
    return "unused";
  },
  async verify() {
    return false;
  },
};

const config: CoreConfig = {
  demoMode: false,
  secureCookies: true,
};

const services: Services = { db, sessions, eventsQueue, passwords, config };

const app = createApp(() => services);

const BASE = "https://example.com";

describe("createApp API mounts", () => {
  it("serves health under /v1 and /api", async () => {
    for (const prefix of ["/v1", "/api"]) {
      const res = await app.request(`${BASE}${prefix}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
  });

  it("serves the same setup status under /v1 and /api", async () => {
    const v1 = await app.request(`${BASE}/v1/setup/status`);
    const api = await app.request(`${BASE}/api/setup/status`);
    expect(v1.status).toBe(200);
    expect(api.status).toBe(200);
    expect(await v1.json()).toEqual(await api.json());
  });

  it("rejects an unauthenticated action call with 401", async () => {
    for (const prefix of ["/v1", "/api"]) {
      const res = await app.request(`${BASE}${prefix}/actions/layer.list`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
  });
});
