import { Hono } from "hono";
import { sanitizeError } from "./errors";
import type { Env } from "./env";
import { requireAuth, type AppEnv } from "./middleware/auth";
import { demoGuard } from "./middleware/demo-guard";
import { tenantScope } from "./middleware/tenant";
import { authRoutes, setupRoutes } from "./routes/auth";
import { actionRoutes } from "./routes/actions";
import { auditRoutes } from "./routes/audit";
import { catalogRoutes } from "./routes/catalog";
import { eventRoutes } from "./routes/events";
import { mcpRoutes } from "./mcp/http";
import { handleScheduledCleanup } from "./cron/cleanup";
import { handleDemoReset } from "./cron/demo-reset";
import { handleQjSync } from "./cron/qj-sync";
import { handleScheduledReportRefresh } from "./cron/report-refresh";
import { handleEventIngestBatch } from "./queues/event-ingest";

/** Keep in sync with [[triggers]] crons in wrangler.toml. */
const CLEANUP_CRON = "37 3 * * *";
const REPORT_REFRESH_CRON = "13,43 * * * *";
const QJ_SYNC_CRON = "23,53 * * * *";
const DEMO_RESET_CRON = "17 3 * * *";

const app = new Hono<AppEnv>();

export { sanitizeError } from "./errors";

app.onError((err, c) => {
  console.error(sanitizeError(err));
  return c.json({ error: "internal_server_error" }, 500);
});

app.get("/api/health", (c) => c.json({ ok: true }));

app.route("/api/setup", setupRoutes);
app.route("/api/auth", authRoutes);
// Command layer: authenticate, scope to the tenant, then let the demo guard
// inspect the targeted action name before dispatch.
app.use("/api/actions/:name", requireAuth, tenantScope, demoGuard);
app.route("/api/actions", actionRoutes);
app.route("/api/actions-catalog", catalogRoutes);
app.route("/api/audit-logs", auditRoutes);
app.route("/api/events", eventRoutes);
app.route("/api/mcp", mcpRoutes);

export { app };
export default {
  fetch: app.fetch,
  queue(batch, env) {
    return handleEventIngestBatch(batch, env);
  },
  // Workers exposes `waitUntil` on the execution context (third argument), not
  // on the scheduled controller. The waitUntil keeps the job alive past the
  // handler's return. Each trigger maps to its own job so a cleanup run never
  // waits on a report refresh (and vice versa).
  scheduled: (controller, env, ctx) => {
    if (controller.cron === REPORT_REFRESH_CRON) {
      ctx.waitUntil(handleScheduledReportRefresh(env));
      return;
    }
    if (controller.cron === CLEANUP_CRON) {
      ctx.waitUntil(handleScheduledCleanup(env));
      return;
    }
    if (controller.cron === QJ_SYNC_CRON) {
      ctx.waitUntil(handleQjSync(env));
      return;
    }
    // Demo-only daily reseed. The handler itself checks DEMO_MODE, so a
    // non-demo deployment that somehow receives this trigger stays inert.
    if (controller.cron === DEMO_RESET_CRON) {
      ctx.waitUntil(handleDemoReset(env));
      return;
    }
    ctx.waitUntil(
      Promise.all([
        handleScheduledCleanup(env),
        handleScheduledReportRefresh(env),
        handleQjSync(env),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;
