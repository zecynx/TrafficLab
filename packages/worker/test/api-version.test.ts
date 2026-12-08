/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

describe("API version aliases", () => {
  it("serves /health under both prefixes", async () => {
    for (const prefix of ["/api", "/v1"]) {
      const res = await SELF.fetch(`https://example.com${prefix}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
  });

  it("serves setup status and unknown actions with identical envelopes", async () => {
    for (const prefix of ["/api", "/v1"]) {
      const setup = await SELF.fetch(`https://example.com${prefix}/setup/status`);
      expect(setup.status).toBe(200);
      expect(await setup.json()).toMatchObject({ needsSetup: expect.any(Boolean) });

      const unknown = await SELF.fetch(
        `https://example.com${prefix}/actions/nope`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      );
      expect(unknown.status).toBe(401);
      expect(await unknown.json()).toEqual({ error: "unauthorized" });
    }
  });
});
