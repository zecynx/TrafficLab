import { coreConfigFromEnv } from "../adapters/core-config";
import { hashPassword, verifyPassword } from "../auth/crypto";
import { createDb } from "../db/client";
import { isDemoMode } from "../demo/gate";
import { seedDemo } from "../demo/seed";
import type { Env } from "../env";

/**
 * Daily demo reset (03:17 UTC, matching QueryJudge's demo cadence).
 *
 * Only a deployment that opted into `DEMO_MODE = "true"` is touched; anywhere
 * else the job is inert. `seedDemo` wipes the demo tenant and rebuilds it, so
 * a failed run is safely retried by the next cron invocation. A failure is
 * logged rather than thrown: the Worker's `waitUntil` should not surface an
 * unhandled rejection, and the instance simply stays degraded until the next
 * reset.
 */
export async function handleDemoReset(env: Env): Promise<void> {
  if (!isDemoMode(coreConfigFromEnv(env))) return;

  try {
    await seedDemo(createDb(env), {
      hash: hashPassword,
      verify: verifyPassword,
    });
    console.log("demo-reset: reseeded demo tenant");
  } catch (error) {
    console.error("demo-reset: reseed failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
