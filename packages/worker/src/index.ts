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
import { demoRoutes } from "./routes/demo";
import { eventRoutes } from "./routes/events";
import { tenantRoutes } from "./routes/tenant";
import { mcpRoutes } from "./mcp/http";
import { handleScheduledCleanup } from "./cron/cleanup";
import { handleDemoReset } from "./cron/demo-reset";
import { handleQjSync } from "./cron/qj-sync";
import { handleScheduledReportRefresh } from "./cron/report-refresh";
import { DEMO_RESET_CRON } from "./demo/gate";
import { handleEventIngestBatch } from "./queues/event-ingest";

/** Keep in sync with [[triggers]] crons in wrangler.toml. */
const CLEANUP_CRON = "37 3 * * *";
const REPORT_REFRESH_CRON = "13,43 * * * *";
const QJ_SYNC_CRON = "23,53 * * * *";

export { sanitizeError } from "./errors";

/**
 * Routes that live under every API version prefix (`/api`, `/v1`). The prefix
 * itself is applied by the caller so the same sub-app can be mounted more than
 * once. Exported for M9, which moves this factory into core.
 */
export function createApiApp(): Hono<AppEnv> {
  const api = new Hono<AppEnv>();

  api.get("/health", (c) => c.json({ ok: true }));

  api.route("/setup", setupRoutes);
  api.route("/auth", authRoutes);
  // Command layer: authenticate, scope to the tenant, then let the demo guard
  // inspect the targeted action name before dispatch. Registered on the
  // sub-app so it applies under every mount.
  api.use("/actions/:name", requireAuth, tenantScope, demoGuard);
  api.route("/actions", actionRoutes);
  api.route("/actions-catalog", catalogRoutes);
  api.route("/audit-logs", auditRoutes);
  api.route("/events", eventRoutes);
  api.route("/tenant", tenantRoutes);
  api.route("/demo", demoRoutes);
  api.route("/mcp", mcpRoutes);

  return api;
}

const app = new Hono<AppEnv>();

app.onError((err, c) => {
  console.error(sanitizeError(err));
  return c.json({ error: "internal_server_error" }, 500);
});

// `/v1` is the formal API. `/api` is a frozen alias with identical paths,
// responses, status codes and auth semantics; new routes go in createApiApp().
const api = createApiApp();
app.route("/api", api);
app.route("/v1", api);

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
