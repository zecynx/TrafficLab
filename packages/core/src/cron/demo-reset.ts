import type { CoreConfig } from "../config";
import type { Database } from "../db/database";
import { isDemoMode } from "../demo/gate";
import { seedDemo } from "../demo/seed";
import type { PasswordHasher } from "../ports";

/**
 * Daily demo reset (03:17 UTC, matching QueryJudge's demo cadence).
 *
 * Only a deployment that opted into `DEMO_MODE = "true"` is touched; anywhere
 * else the job is inert. `seedDemo` wipes the demo tenant and rebuilds it, so
 * a failed run is safely retried by the next cron invocation. A failure is
 * logged rather than thrown: the host's `waitUntil` should not surface an
 * unhandled rejection, and the instance simply stays degraded until the next
 * reset.
 */
export async function handleDemoReset(
  db: Database,
  passwords: PasswordHasher,
  config: CoreConfig,
): Promise<void> {
  if (!isDemoMode(config)) return;

  try {
    await seedDemo(db, passwords);
    console.log("demo-reset: reseeded demo tenant");
  } catch (error) {
    console.error("demo-reset: reseed failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
