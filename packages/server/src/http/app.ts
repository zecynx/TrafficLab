import { serveStatic } from "@hono/node-server/serve-static";
import type { Services } from "@trafficlab/core/ports";
import { createApp } from "@trafficlab/core/runtime/app";

/** Paths owned by the API; these must never fall through to the SPA. */
function isApiPath(pathname: string): boolean {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/v1" ||
    pathname.startsWith("/v1/")
  );
}

/**
 * The core app plus static hosting for the built web assets.
 *
 * Static files and `index.html` are served through a catch-all that runs only
 * after the API routes have had a chance to match. Unknown API paths stop at
 * the JSON 404 below; only non-API GETs fall back to the SPA entry point.
 */
export function createHttpApp(deps: { services: Services; staticDir: string }) {
  const app = createApp(() => deps.services);

  app.use("*", serveStatic({ root: deps.staticDir }));

  app.get("*", (c, next) => {
    if (isApiPath(c.req.path)) return next();
    return serveStatic({ root: deps.staticDir, path: "index.html" })(c, next);
  });

  app.notFound((c) => {
    if (isApiPath(c.req.path)) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.text("not_found", 404);
  });

  return app;
}
