import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ServerConfig {
  port: number;
  host: string;
  databasePath: string;
  migrationsDir: string;
  staticDir: string;
  credentialKey?: string;
  demoMode: boolean;
  demoResetToken?: string;
  secureCookies: boolean;
}

const DEFAULT_PORT = 3000;
/**
 * Bind loopback by default so a local server is not exposed by accident.
 * Containers and other remote deployments must set `HOST=0.0.0.0`.
 */
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_DATABASE_PATH = "./data/trafficlab.db";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

function firstExisting(candidates: string[]): string {
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

/**
 * Resolve `packages/core/drizzle` from both source (`src/`) and bundled
 * (`dist/server.mjs`) layouts, with a cwd-relative fallback for unusual
 * invocations. `MIGRATIONS_DIR` always takes precedence via `loadConfig`.
 */
export function resolveDefaultMigrationsDir(): string {
  return firstExisting([
    path.resolve(moduleDir, "../../core/drizzle"),
    path.resolve(process.cwd(), "../core/drizzle"),
  ]);
}

/** Resolve the built web assets (`packages/web/dist`) during local runs. */
export function resolveDefaultStaticDir(): string {
  return firstExisting([
    path.resolve(moduleDir, "../../web/dist"),
    path.resolve(process.cwd(), "../web/dist"),
  ]);
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parsePort(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535 ? parsed : DEFAULT_PORT;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const host = optional(env.HOST);
  const databasePath = optional(env.DATABASE_PATH);
  const migrationsDir = optional(env.MIGRATIONS_DIR);
  const staticDir = optional(env.STATIC_DIR);

  return {
    port: parsePort(env.PORT),
    host: host ?? DEFAULT_HOST,
    databasePath: databasePath ?? DEFAULT_DATABASE_PATH,
    migrationsDir: migrationsDir ?? resolveDefaultMigrationsDir(),
    staticDir: staticDir ?? resolveDefaultStaticDir(),
    credentialKey: optional(env.CREDENTIAL_KEY),
    demoMode: env.DEMO_MODE === "true",
    demoResetToken: optional(env.DEMO_RESET_TOKEN),
    secureCookies: env.COOKIE_SECURE !== "false",
  };
}
