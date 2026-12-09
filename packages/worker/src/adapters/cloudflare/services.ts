import { createDemoPasswordHasher } from "@trafficlab/core/auth/demo-password";
import type { CoreConfig } from "@trafficlab/core/config";
import type { Services } from "@trafficlab/core/ports";
import { hashPassword, verifyPassword } from "../../auth/crypto";
import { createDb } from "../../db/client";
import type { Env } from "../../env";

/**
 * Bridge from the Worker `Env` bindings to the platform-neutral `CoreConfig`.
 * The Node adapter will derive the same shape from its own configuration; the
 * domain layer only ever sees `CoreConfig`.
 */
export function coreConfigFromEnv(env: Env): CoreConfig {
  return {
    credentialKey: env.CREDENTIAL_KEY,
    demoMode: env.DEMO_MODE === "true",
    demoResetToken: env.DEMO_RESET_TOKEN,
    // The worker has always emitted `Secure` session cookies unconditionally.
    // The Node server will make this configurable through its own adapter.
    secureCookies: true,
  };
}

/**
 * Build the core platform ports from the Worker bindings. The D1-backed
 * database, KV session store, Queue producer, and password hasher all satisfy
 * the core ports structurally. Demo mode swaps the Argon2-WASM hasher for the
 * cheap WebCrypto hasher; every other environment keeps Argon2.
 */
export function buildServices(env: Env): Services {
  const config = coreConfigFromEnv(env);
  return {
    db: createDb(env),
    sessions: env.SESSIONS,
    // `Queue.send` resolves to a send response; the port only awaits delivery.
    eventsQueue: env.EVENTS_QUEUE as unknown as Services["eventsQueue"],
    passwords: config.demoMode
      ? createDemoPasswordHasher()
      : { hash: hashPassword, verify: verifyPassword },
    config,
  };
}
