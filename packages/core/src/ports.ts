import type { CoreConfig } from "./config";
import type { Database } from "./db/database";

export type { CoreConfig } from "./config";

/** Key/value session storage (Cloudflare KV, SQLite, in-memory, ...). */
export interface SessionStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Password hashing strategy (argon2 on both platforms). */
export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, password: string): Promise<boolean>;
}

/** Durable or in-process work queue (Cloudflare Queue, SQLite, ...). */
export interface JobQueue<T> {
  send(body: T, options?: { delaySeconds?: number }): Promise<void>;
  sendBatch(messages: { body: T }[]): Promise<void>;
}

/** Everything the platform-neutral domain layer needs from its host. */
export interface Services {
  db: Database;
  sessions: SessionStore;
  eventsQueue: JobQueue<unknown>;
  passwords: PasswordHasher;
  config: CoreConfig;
}
