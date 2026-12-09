import { Hono } from "hono";
import { coreConfigFromEnv } from "../adapters/core-config";
import { hashPassword, verifyPassword } from "../auth/crypto";
import { createDb } from "../db/client";
import { DEMO_RESET_CRON, isDemoMode } from "../demo/gate";
import { seedDemo } from "../demo/seed";
import type { AppEnv } from "../middleware/auth";

/**
 * Public demo self-description plus a token-guarded manual reseed.
 *
 * The status endpoint is safe on every deployment: outside demo mode it only
 * says `{ demo: false }`. The reset runs the same `seedDemo` as the 03:17 UTC
 * cron so a fresh demo deployment does not have to wait for the next trigger;
 * it stays a 404 outside demo mode and 503 until the operator configures
 * `DEMO_RESET_TOKEN`. The token is only ever compared, never echoed or logged.
 */
export const demoRoutes = new Hono<AppEnv>();

demoRoutes.get("/status", (c) => {
  if (!isDemoMode(coreConfigFromEnv(c.env))) return c.json({ demo: false });
  return c.json({ demo: true, resetCron: DEMO_RESET_CRON });
});

demoRoutes.post("/reset", async (c) => {
  if (!isDemoMode(coreConfigFromEnv(c.env))) {
    return c.json({ error: "not_found" }, 404);
  }
  if (!c.env.DEMO_RESET_TOKEN) {
    return c.json({ error: "demo_reset_not_configured" }, 503);
  }
  if (c.req.header("authorization") !== `Bearer ${c.env.DEMO_RESET_TOKEN}`) {
    return c.json({ error: "unauthorized" }, 401);
  }

  await seedDemo(createDb(c.env), {
    hash: hashPassword,
    verify: verifyPassword,
  });
  return c.json({ ok: true });
});
