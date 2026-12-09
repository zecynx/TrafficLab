/**
 * Compatibility shim: the Worker `Env` → `CoreConfig` mapping now lives with
 * the Cloudflare adapter. Kept for existing call sites that derive config from
 * bindings directly.
 */
export { coreConfigFromEnv } from "./cloudflare/services";
