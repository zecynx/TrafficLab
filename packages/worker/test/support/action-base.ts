import { env } from "cloudflare:test";
import type { JobQueue } from "@trafficlab/core/ports";
import { hashPassword, verifyPassword } from "../../src/auth/crypto";
import type { ActionContext, Actor } from "../../src/actions/types";
import type { EventIngestMessage } from "../../src/actions/event";
import type { WorkerDatabase } from "../../src/db/client";
import type { Env } from "../../src/env";

const testEnv = env as unknown as Env;

/**
 * Build the port-based dispatch base for direct `dispatchAction` calls in
 * Worker tests. KV structurally satisfies `SessionStore`; the queue mock only
 * needs `send`/`sendBatch`.
 */
export function actionBase(db: WorkerDatabase, eventsQueue: Queue) {
  return {
    db,
    sessions: testEnv.SESSIONS,
    eventsQueue: eventsQueue as unknown as JobQueue<EventIngestMessage>,
    passwords: { hash: hashPassword, verify: verifyPassword },
    config: {
      credentialKey: testEnv.CREDENTIAL_KEY,
      demoMode: testEnv.DEMO_MODE === "true",
      demoResetToken: testEnv.DEMO_RESET_TOKEN,
      secureCookies: true,
    },
  };
}

/** Direct `ActionContext` for tests that invoke an action handler themselves. */
export function makeActionContext(
  db: WorkerDatabase,
  actor: Actor,
): ActionContext {
  return { ...actionBase(db, {} as Queue), actor };
}
