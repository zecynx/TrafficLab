import type { CoreConfig } from "@trafficlab/core/config";
import type { Env } from "../env";

/**
 * Temporary bridge from the Worker `Env` bindings to the platform-neutral
 * `CoreConfig`. Task 7 replaces this with `services.config`; until then every
 * worker call site that needs demo/config values derives them here once.
 */
export function coreConfigFromEnv(env: Env): CoreConfig {
  return {
    credentialKey: env.CREDENTIAL_KEY,
    demoMode: env.DEMO_MODE === "true",
    demoResetToken: env.DEMO_RESET_TOKEN,
    // The worker has always emitted `Secure` session cookies unconditionally.
    secureCookies: true,
  };
}
