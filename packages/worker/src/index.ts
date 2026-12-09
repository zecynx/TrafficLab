import type { Services } from "@trafficlab/core/ports";
import { createApp, createApiApp } from "@trafficlab/core/runtime/app";
import { handleQueue, handleScheduled } from "./adapters/cloudflare/entry";
import { buildServices as buildCloudflareServices } from "./adapters/cloudflare/services";
import type { Env } from "./env";

export { sanitizeError } from "./errors";
export { createApiApp };

/**
 * Resolve the core ports from raw Worker bindings. Kept for request-scoped
 * call sites that hand `withServices` a bindings record; the Cloudflare
 * adapter's `buildServices(env: Env)` is the single implementation.
 */
export function buildServices(bindings: Record<string, unknown>): Services {
  return buildCloudflareServices(bindings as unknown as Env);
}

/** The `/api` + `/v1` API surface, mounted on the Worker fetch handler. */
export const app = createApp(buildServices);

export default {
  fetch: app.fetch,
  queue: handleQueue,
  scheduled: handleScheduled,
} satisfies ExportedHandler<Env>;
