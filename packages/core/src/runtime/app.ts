import { Hono } from "hono";
import { sanitizeError } from "../errors";
import { requireAuth } from "../middleware/auth";
import { demoGuard } from "../middleware/demo-guard";
import { tenantScope } from "../middleware/tenant";
import { mcpRoutes } from "../mcp/http";
import { actionRoutes } from "../routes/actions";
import { auditRoutes } from "../routes/audit";
import { authRoutes, setupRoutes } from "../routes/auth";
import { catalogRoutes } from "../routes/catalog";
import { demoRoutes } from "../routes/demo";
import { eventRoutes } from "../routes/events";
import { tenantRoutes } from "../routes/tenant";
import type { AppEnv } from "./context";
import { withServices, type ServiceFactory } from "./services";

export { services, dbFor, withServices } from "./services";
export type { ServiceFactory } from "./services";
export type { AppEnv } from "./context";

/**
 * Routes that live under every API version prefix (`/api`, `/v1`). The prefix
 * itself is applied by the caller so the same sub-app can be mounted more than
 * once.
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

/**
 * Assemble the HTTP surface on top of an adapter-supplied service factory.
 * `/v1` is the formal API. `/api` is a frozen alias with identical paths,
 * responses, status codes and auth semantics; new routes go in createApiApp().
 */
export function createApp(buildServices: ServiceFactory): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("*", withServices(buildServices));

  app.onError((err, c) => {
    console.error(sanitizeError(err));
    return c.json({ error: "internal_server_error" }, 500);
  });

  const api = createApiApp();
  app.route("/api", api);
  app.route("/v1", api);

  return app;
}
