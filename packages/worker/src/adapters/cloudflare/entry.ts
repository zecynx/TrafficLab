import { handleScheduledCleanup } from "@trafficlab/core/cron/cleanup";
import { handleDemoReset } from "@trafficlab/core/cron/demo-reset";
import { handleQjSync } from "@trafficlab/core/cron/qj-sync";
import { handleScheduledReportRefresh } from "@trafficlab/core/cron/report-refresh";
import { DEMO_RESET_CRON } from "@trafficlab/core/demo/gate";
import { handleEventIngestBatch } from "@trafficlab/core/queues/event-ingest";
import type { Env } from "../../env";
import { buildServices } from "./services";

/** Keep in sync with [[triggers]] crons in wrangler.toml. */
const CLEANUP_CRON = "37 3 * * *";
const REPORT_REFRESH_CRON = "13,43 * * * *";
const QJ_SYNC_CRON = "23,53 * * * *";

/** Queue consumer for the `event-ingest` producer. */
export function handleQueue(
  batch: MessageBatch,
  env: Env,
  _ctx?: ExecutionContext,
): Promise<void> {
  const services = buildServices(env);
  return handleEventIngestBatch(services.db, services.config, batch);
}

/**
 * Cron dispatcher. Workers exposes `waitUntil` on the execution context (third
 * argument), not on the scheduled controller. The `waitUntil` keeps the job
 * alive past the handler's return. Each trigger maps to its own job so a
 * cleanup run never waits on a report refresh (and vice versa).
 */
export function handleScheduled(
  controller: ScheduledController,
  env: Env,
  ctx: ExecutionContext,
): void {
  const services = buildServices(env);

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
  // Demo-only reseed compatibility path. `[env.demo]` declares `crons = []`
  // (CI imports seed SQL instead), but a host that schedules this trigger
  // still works. The handler itself checks DEMO_MODE, so a non-demo
  // deployment that somehow receives it stays inert.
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
}
