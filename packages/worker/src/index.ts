import { Hono } from "hono";
import type { Env } from "./env";

const app = new Hono<{ Bindings: Env }>();

/**
 * Placeholder error sanitizer. Task 5 replaces this with the full
 * DrizzleQueryError-aware implementation that strips bound parameters.
 */
function sanitizeError(err: unknown): unknown {
  return err;
}

app.onError((err, c) => {
  console.error(sanitizeError(err));
  return c.json({ error: "internal_server_error" }, 500);
});

app.get("/api/health", (c) => c.json({ ok: true }));

export { app };
export default { fetch: app.fetch } satisfies ExportedHandler<Env>;
