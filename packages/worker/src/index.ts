import { DrizzleQueryError } from "drizzle-orm";
import { Hono } from "hono";
import type { Env } from "./env";
import type { AppEnv } from "./middleware/auth";
import { authRoutes, setupRoutes } from "./routes/auth";
import { actionRoutes } from "./routes/actions";
import { auditRoutes } from "./routes/audit";
import { catalogRoutes } from "./routes/catalog";
import { eventRoutes } from "./routes/events";
import { mcpRoutes } from "./mcp/http";
import { handleScheduledCleanup } from "./cron/cleanup";
import { handleQjSync } from "./cron/qj-sync";
import { handleScheduledReportRefresh } from "./cron/report-refresh";
import { handleEventIngestBatch } from "./queues/event-ingest";

/** Keep in sync with [[triggers]] crons in wrangler.toml. */
export const CLEANUP_CRON = "37 3 * * *";
export const REPORT_REFRESH_CRON = "13,43 * * * *";
export const QJ_SYNC_CRON = "23,53 * * * *";

const app = new Hono<AppEnv>();

/**
 * `instanceof` can fail when duplicate copies of drizzle-orm are bundled
 * (worker + test runner), so fall back to the constructor name.
 */
function isDrizzleQueryError(err: unknown): err is DrizzleQueryError {
  if (err instanceof DrizzleQueryError) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { constructor?: { name?: string } }).constructor?.name ===
      "DrizzleQueryError"
  );
}

/**
 * Strip bind parameters from Drizzle query errors: they may contain token
 * hashes or other secrets. Rebuild the message without the `params: ...`
 * suffix and drop the `params` field entirely.
 */
export function sanitizeError(err: unknown): unknown {
  if (isDrizzleQueryError(err)) {
    return {
      name: err.constructor?.name ?? "DrizzleQueryError",
      message: `Failed query: ${err.query}`,
      query: err.query,
      cause: err.cause ? sanitizeError(err.cause) : undefined,
    };
  }
  return err;
}

app.onError((err, c) => {
  console.error(sanitizeError(err));
  return c.json({ error: "internal_server_error" }, 500);
});

app.get("/api/health", (c) => c.json({ ok: true }));

app.route("/api/setup", setupRoutes);
app.route("/api/auth", authRoutes);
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
    ctx.waitUntil(
      Promise.all([
        handleScheduledCleanup(env),
        handleScheduledReportRefresh(env),
        handleQjSync(env),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;
