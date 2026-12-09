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

/** One raw product event, shared by the action layer and queue consumer. */
export interface EventInput {
  unit_id: string;
  experiment_id: string;
  variant_id?: string;
  config_version?: number;
  event_id?: string;
  event_name: string;
  ts: number;
  props?: Record<string, unknown>;
  /** Request context carrying the Phase 1 dimension values. */
  context?: EventContext;
}

/**
 * Dimension-bearing subset of the Phase 0 context envelope.
 *
 * Full envelope validation remains Phase 2 work; this is the type source of
 * truth hosts use when attaching request context to an event.
 */
export interface EventContext {
  device?: "desktop" | "mobile" | "tablet" | "unknown" | string;
  market?: string;
  category_id?: string;
  intent_types?: string[];
  frequency_bucket?: string;
  query_set_id?: string;
  branded?: boolean;
  eligible?: boolean;
  assigned?: boolean;
  triggered?: boolean;
  exposed?: boolean;
  query_hash?: string;
}

/** One `event-ingest` queue message carries the whole request's valid rows. */
export interface EventIngestMessage {
  events: EventInput[];
}

/** Everything the platform-neutral domain layer needs from its host. */
export interface Services {
  db: Database;
  sessions: SessionStore;
  eventsQueue: JobQueue<EventIngestMessage>;
  passwords: PasswordHasher;
  config: CoreConfig;
}
