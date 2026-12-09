import type { Services } from "@trafficlab/core/ports";
import { hashPassword, verifyPassword } from "../auth/crypto";
import { createDb } from "../db/client";
import type { Env } from "../env";
import { coreConfigFromEnv } from "./core-config";

/**
 * Build the platform ports `dispatchAction` needs from the Worker bindings.
 * The D1-backed database and KV sessions satisfy the core ports structurally;
 * password hashing stays Worker-side because it depends on the WASM bindings.
 */
export function actionServicesFromEnv(
  env: Env,
): Pick<Services, "db" | "sessions" | "eventsQueue" | "passwords" | "config"> {
  return {
    db: createDb(env),
    sessions: env.SESSIONS,
    // `Queue.send` resolves to a send response; the port only awaits delivery.
    eventsQueue: env.EVENTS_QUEUE as unknown as Services["eventsQueue"],
    passwords: { hash: hashPassword, verify: verifyPassword },
    config: coreConfigFromEnv(env),
  };
}
