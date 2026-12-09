import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Database } from "../db/database";
import type { Services } from "../ports";
import type { AppEnv } from "./context";

/** Build the platform ports from a request's bindings. */
export type ServiceFactory = (
  bindings: Record<string, unknown>,
) => Services | Promise<Services>;

/** The ports resolved for this request. */
export function services(c: Context<AppEnv>): Services {
  return c.get("services");
}

/** The request-scoped database port. */
export function dbFor(c: Context<AppEnv>): Database {
  return services(c).db;
}

/**
 * Resolve the platform ports exactly once per request and expose them to every
 * downstream handler. Adapters pass their bindings (D1, KV, Queue, secrets,
 * ...); core never reads `c.env` again.
 */
export function withServices(buildServices: ServiceFactory) {
  return createMiddleware<AppEnv>(async (c, next) => {
    c.set("services", await buildServices(c.env));
    await next();
  });
}
