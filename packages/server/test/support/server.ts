import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import BetterSqlite3 from "better-sqlite3";
import type { ServerConfig } from "../../src/config";
import { startServer } from "../../src/runtime/bootstrap";

/** Session cookie name issued by the core auth routes. */
export const SESSION_COOKIE = "tl_session";

/** The first admin registered against a fresh test database. */
export interface AdminCredentials {
  email: string;
  password: string;
  name: string;
}

export const ADMIN_CREDENTIALS: AdminCredentials = {
  email: "admin@example.com",
  password: "correct horse battery",
  name: "Admin",
};

export interface WaitForOptions {
  /** Overall budget before the wait fails. Defaults to 10s. */
  timeoutMs?: number;
  /** Poll interval; this is a bounded poll, never a fixed sleep. */
  intervalMs?: number;
  /** Included in the timeout error to identify the awaited effect. */
  description?: string;
}

export interface JsonRequestOptions {
  method?: string;
  /** Serialized as JSON; when present the method defaults to POST. */
  body?: unknown;
  /** `undefined` uses the server's current session cookie; `null` omits it. */
  cookie?: string | null;
  headers?: Record<string, string>;
}

export interface JsonResponse<T = unknown> {
  status: number;
  headers: Headers;
  body: T;
}

export interface ActionOptions {
  prefix?: "/v1" | "/api";
  cookie?: string | null;
}

export interface TestServer {
  readonly url: string;
  readonly port: number;
  readonly workDir: string;
  readonly databasePath: string;
  readonly staticDir: string;
  /** Session cookie captured by the most recent register/login call. */
  cookie: string | undefined;
  /** Raw request against the running server; paths may be absolute or relative. */
  request(pathOrUrl: string, init?: RequestInit): Promise<Response>;
  /** JSON request with cookie handling and parsed response body. */
  json<T = unknown>(
    pathOrUrl: string,
    options?: JsonRequestOptions,
  ): Promise<JsonResponse<T>>;
  /** Register the first admin and capture its session cookie. */
  register(overrides?: Partial<AdminCredentials>): Promise<string>;
  /** Log the admin in (exercising the real password path) and capture its cookie. */
  login(credentials?: Partial<AdminCredentials>): Promise<string>;
  /** POST an action and require a 200 JSON response. */
  action<T = unknown>(
    name: string,
    input: unknown,
    options?: ActionOptions,
  ): Promise<T>;
  /** Poll `check` until it returns a truthy value or the budget runs out. */
  waitFor<T>(
    check: () =>
      | T
      | null
      | undefined
      | false
      | Promise<T | null | undefined | false>,
    options?: WaitForOptions,
  ): Promise<T>;
  /** Count rows in a test database table through an independent read connection. */
  count(table: string): number;
  close(): Promise<void>;
}

const INDEX_HTML = "<!doctype html><title>TrafficLab</title><div id=app></div>";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_INTERVAL_MS = 25;

const TABLE_NAME = /^[a-z_][a-z0-9_]*$/;

/**
 * Bounded poll for asynchronous effects (queue consumption, fallback refresh).
 * It samples the observable condition instead of sleeping for an arbitrary
 * duration, and reports the last error so a thrown 500 is not mistaken for
 * "not ready yet".
 */
export async function waitFor<T>(
  check: () =>
    | T
    | null
    | undefined
    | false
    | Promise<T | null | undefined | false>,
  options: WaitForOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const description = options.description ?? "condition";
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }

    if (Date.now() >= deadline) {
      const suffix =
        lastError === undefined
          ? ""
          : `; last error: ${
              lastError instanceof Error ? lastError.message : String(lastError)
            }`;
      throw new Error(
        `waitFor timed out after ${timeoutMs}ms waiting for ${description}${suffix}`,
      );
    }
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** The `tl_session=<token>` pair from a `set-cookie` header, attributes dropped. */
function extractSessionCookie(headers: Headers): string {
  const withSetCookie = headers as Headers & {
    getSetCookie?: () => string[];
  };
  const setCookies =
    withSetCookie.getSetCookie?.() ??
    (headers.get("set-cookie") === null ? [] : [headers.get("set-cookie")!]);
  const value = setCookies.find((cookie) =>
    cookie.startsWith(`${SESSION_COOKIE}=`),
  );
  if (value === undefined) {
    throw new Error(`response has no ${SESSION_COOKIE} cookie`);
  }
  return value.split(";")[0]!;
}

function absoluteUrl(base: string, pathOrUrl: string): string {
  return /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${base}${pathOrUrl}`;
}

/**
 * Boot a real Node server against a throwaway SQLite database and static dir.
 *
 * The returned helper speaks only HTTP for behaviour (plus a read-only row
 * counter for cheap invariant checks), so the tests exercise the same
 * bootstrap, middleware, queue, and SQLite adapter production uses.
 */
export async function startTestServer(
  overrides: Partial<ServerConfig> = {},
): Promise<TestServer> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "trafficlab-server-e2e-"));
  const staticDir = path.join(workDir, "web");
  const databasePath = path.join(workDir, "data", "trafficlab.db");
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, "index.html"), INDEX_HTML);

  let running;
  try {
    running = await startServer({
      port: 0,
      databasePath,
      staticDir,
      ...overrides,
    });
  } catch (error) {
    fs.rmSync(workDir, { recursive: true, force: true });
    throw error;
  }

  // A separate connection only reads committed rows; WAL makes that safe while
  // the server's connection is writing.
  const reader = new BetterSqlite3(databasePath, { fileMustExist: true });
  reader.pragma("busy_timeout = 5000");

  let cookie: string | undefined;

  const server: TestServer = {
    url: running.url,
    port: running.port,
    workDir,
    databasePath,
    staticDir,
    get cookie() {
      return cookie;
    },
    set cookie(value: string | undefined) {
      cookie = value;
    },

    request(pathOrUrl, init) {
      return fetch(absoluteUrl(running.url, pathOrUrl), init);
    },

    async json<T>(pathOrUrl: string, options: JsonRequestOptions = {}) {
      const headers = new Headers(options.headers);
      const method =
        options.method ?? (options.body === undefined ? "GET" : "POST");
      const body =
        options.body === undefined ? undefined : JSON.stringify(options.body);
      if (body !== undefined && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }

      const effectiveCookie =
        options.cookie === undefined ? cookie : options.cookie;
      if (effectiveCookie) headers.set("cookie", effectiveCookie);

      const response = await fetch(absoluteUrl(running.url, pathOrUrl), {
        method,
        headers,
        body,
      });
      const text = await response.text();
      return {
        status: response.status,
        headers: response.headers,
        body: (text === "" ? undefined : JSON.parse(text)) as T,
      };
    },

    async register(overrides = {}) {
      const credentials = { ...ADMIN_CREDENTIALS, ...overrides };
      const response = await server.json("/v1/auth/register", {
        body: credentials,
        cookie: null,
      });
      if (response.status !== 200) {
        throw new Error(
          `register failed: ${response.status} ${JSON.stringify(response.body)}`,
        );
      }
      cookie = extractSessionCookie(response.headers);
      return cookie;
    },

    async login(overrides = {}) {
      const credentials = { ...ADMIN_CREDENTIALS, ...overrides };
      const response = await server.json("/v1/auth/login", {
        body: {
          email: credentials.email,
          password: credentials.password,
        },
        cookie: null,
      });
      if (response.status !== 200) {
        throw new Error(
          `login failed: ${response.status} ${JSON.stringify(response.body)}`,
        );
      }
      cookie = extractSessionCookie(response.headers);
      return cookie;
    },

    async action<T>(name: string, input: unknown, options: ActionOptions = {}) {
      const prefix = options.prefix ?? "/v1";
      const response = await server.json<T>(`${prefix}/actions/${name}`, {
        body: input,
        ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      });
      if (response.status !== 200) {
        throw new Error(
          `action ${name} failed: ${response.status} ${JSON.stringify(response.body)}`,
        );
      }
      return response.body;
    },

    waitFor,

    count(table: string) {
      if (!TABLE_NAME.test(table)) {
        throw new Error(`invalid table name: ${table}`);
      }
      const row = reader
        .prepare(`select count(*) as n from ${table}`)
        .get() as { n: number };
      return row.n;
    },

    async close() {
      reader.close();
      try {
        await running.close();
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    },
  };

  return server;
}
