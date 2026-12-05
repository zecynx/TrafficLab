// `env` imported from `cloudflare:test` / `cloudflare:workers` is typed as the
// global `Cloudflare.Env`. `wrangler types` normally generates this
// augmentation; declare it next to the source of truth so tests using
// `env.DB` typecheck without a generated file.
declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      SESSIONS: KVNamespace;
      ASSETS: Fetcher;
      /** Producer for the `event-ingest` queue. */
      EVENTS_QUEUE: Queue;
      /**
       * Test-only binding: drizzle migrations injected by vitest.config.ts via
       * `readD1Migrations`, then applied by each test file's `beforeAll`.
       * Never set in production.
       */
      TEST_MIGRATIONS?: { name: string; queries: string[] }[];
    }
  }
}

export interface Env extends Cloudflare.Env {}
