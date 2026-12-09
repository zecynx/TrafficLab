import type { Services } from "@trafficlab/core/ports";
import {
  createApp,
  createApiApp,
} from "@trafficlab/core/runtime/app";
import { handleScheduledCleanup } from "@trafficlab/core/cron/cleanup";
import { handleDemoReset } from "@trafficlab/core/cron/demo-reset";
import { handleQjSync } from "@trafficlab/core/cron/qj-sync";
import { handleScheduledReportRefresh } from "@trafficlab/core/cron/report-refresh";
import { handleEventIngestBatch } from "@trafficlab/core/queues/event-ingest";
import { actionServicesFromEnv } from "./adapters/action-services";
import { DEMO_RESET_CRON } from "./demo/gate";
import type { Env } from "./env";

/** Keep in sync with [[triggers]] crons in wrangler.toml. */
const CLEANUP_CRON = "37 3 * * *";
const REPORT_REFRESH_CRON = "13,43 * * * *";
const QJ_SYNC_CRON = "23,53 * * * *";

export { sanitizeError } from "./errors";
export { createApiApp };

/**
 * Temporary adapter mirroring `adapters/cloudflare/*` in the M9 target layout:
 * Task 7 formalizes this module and keeps the entry thin. The D1 database, KV
 * sessions, Queue producer, password hasher, and config all satisfy the core
 * ports structurally.
 */
export function buildServices(bindings: Record<string, unknown>): Services {
  return actionServicesFromEnv(bindings as unknown as Env);
}

/** The `/api` + `/v1` API surface, mounted on the Worker fetch handler. */
export const app = createApp(buildServices);

export default {
  fetch: app.fetch,
  queue(batch, env) {
    const services = buildServices(env as unknown as Record<string, unknown>);
    return handleEventIngestBatch(services.db, services.config, batch);
  },
  // Workers exposes `waitUntil` on the execution context (third argument), not
  // on the scheduled controller. The waitUntil keeps the job alive past the
  // handler's return. Each trigger maps to its own job so a cleanup run never
  // waits on a report refresh (and vice versa).
  scheduled: (controller, env, ctx) => {
    const services = buildServices(env as unknown as Record<string, unknown>);

    if (controller.cron === REPORT_REFRESH_CRON) {
      ctx.waitUntil(handleScheduledReportRefresh(services.db));
      return;
    }
    if (controller.cron === CLEANUP_CRON) {
      ctx.waitUntil(handleScheduledCleanup(services.db));
      return;
    }
    if (controller.cron === QJ_SYNC_CRON) {
      ctx.waitUntil(handleQjSync(services.db, services.config));
      return;
    }
    // Demo-only daily reseed. The handler itself checks DEMO_MODE, so a
    // non-demo deployment that somehow receives this trigger stays inert.
    if (controller.cron === DEMO_RESET_CRON) {
      ctx.waitUntil(
        handleDemoReset(services.db, services.passwords, services.config),
      );
      return;
    }
    ctx.waitUntil(
      Promise.all([
        handleScheduledCleanup(services.db),
        handleScheduledReportRefresh(services.db),
        handleQjSync(services.db, services.config),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;
