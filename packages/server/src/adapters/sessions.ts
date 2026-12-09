import type BetterSqlite3 from "better-sqlite3";
import { SESSION_TTL_SECONDS } from "@trafficlab/core/auth/session";
import type { SessionStore } from "@trafficlab/core/ports";

interface SessionRow {
  data: string;
  expires_at: number;
}

/**
 * Create the server's session table if it does not exist yet. Kept separate
 * from the core migrations because sessions are a host concern (the worker
 * uses KV instead of D1/SQLite).
 */
export function ensureSessionSchema(raw: BetterSqlite3.Database): void {
  raw
    .prepare(
      `CREATE TABLE IF NOT EXISTS sessions (
         token TEXT PRIMARY KEY,
         data TEXT NOT NULL,
         expires_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
    )
    .run();
  raw
    .prepare("CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions (expires_at)")
    .run();
}

/**
 * SQLite-backed `SessionStore`. Tokens are stored verbatim (the core layer
 * supplies its `sess:` prefix), expirations are absolute epoch milliseconds,
 * and expired rows are removed opportunistically on writes and on lookup.
 */
export function createSessionStore(raw: BetterSqlite3.Database): SessionStore {
  ensureSessionSchema(raw);

  const deleteExpired = raw.prepare("DELETE FROM sessions WHERE expires_at <= ?");
  const select = raw.prepare(
    "SELECT data, expires_at FROM sessions WHERE token = ?",
  );
  const upsert = raw.prepare(
    `INSERT INTO sessions (token, data, expires_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (token) DO UPDATE SET
       data = excluded.data,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
  );
  const remove = raw.prepare("DELETE FROM sessions WHERE token = ?");

  return {
    async get(key) {
      const now = Date.now();
      const row = select.get(key) as SessionRow | undefined;
      if (row === undefined) return null;

      if (row.expires_at <= now) {
        remove.run(key);
        return null;
      }

      return row.data;
    },

    async put(key, value, options) {
      const now = Date.now();
      const ttlSeconds = options?.expirationTtl ?? SESSION_TTL_SECONDS;
      const expiresAt = now + ttlSeconds * 1000;

      // Reclaim expired rows as writes happen; no separate cron is required.
      deleteExpired.run(now);
      upsert.run(key, value, expiresAt, now);
    },

    async delete(key) {
      remove.run(key);
    },
  };
}
