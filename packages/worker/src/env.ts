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
       * 32-byte AES-256-GCM master key for sister-project link tokens (64 hex
       * or 44 base64 chars). Optional so a deployment without it still boots;
       * credential writes/reads that need it fail closed at the action layer.
       */
      CREDENTIAL_KEY?: string;
      /**
       * Demo instance master switch, set only via the wrangler `[env.demo]`
       * environment. When !== "true" every demo feature (write guard, daily
       * reseed, demo-only surfaces) is inert — self-hosted deployments are
       * completely unaffected.
       */
      DEMO_MODE?: string;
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
