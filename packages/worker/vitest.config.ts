import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read drizzle-kit generated migrations so tests can apply them to D1.
  const migrations = await readD1Migrations(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../core/drizzle"),
  );

  return {
    test: {
      testTimeout: 20_000,
      hookTimeout: 30_000,
      globalSetup: "./test/bucketing-vectors.global-setup.ts",
    },
    plugins: [
      cloudflareTest({
        // Tests must never open a remote proxy session to Cloudflare.
        remoteBindings: false,
        wrangler: {
          configPath: "./wrangler.toml",
        },
        miniflare: {
          // Test-only binding consumed by test setup via applyD1Migrations.
          bindings: { TEST_MIGRATIONS: migrations },
        },
      }),
    ],
  };
});
