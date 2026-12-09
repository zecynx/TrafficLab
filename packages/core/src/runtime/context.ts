import type { Actor } from "../actions/types";
import type { Services } from "../ports";

/** Per-request variables populated by middleware and read by routes. */
export interface AppVariables {
  actor?: Actor;
  tenantId?: string;
  services: Services;
}

/**
 * Platform-neutral Hono environment. Bindings stay opaque (`Record<string,
 * unknown>`) because each adapter owns its own bindings type; everything the
 * domain layer needs is resolved into `services` once per request by
 * `withServices`.
 */
export type AppEnv = {
  Bindings: Record<string, unknown>;
  Variables: AppVariables;
};
