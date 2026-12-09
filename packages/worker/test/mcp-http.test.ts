/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client";
import {
  apiTokens,
  auditLogs,
  configVersions,
  experiments,
  layers,
  memberships,
  setupState,
  tenants,
  trustPolicies,
  users,
  variants,
} from "../src/db/schema";
import type { Env } from "../src/env";
import { SESSION_COOKIE } from "../src/middleware/auth";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface CatalogEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  sessionOnly: boolean;
}

function sessionCookieOf(res: Response): string {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const values = headers.getSetCookie?.() ?? [];
  const cookie = values.find((value) =>
    value.startsWith(`${SESSION_COOKIE}=`),
  );
  if (cookie === undefined) {
    throw new Error("response has no session cookie");
  }
  return cookie.split(";")[0];
}

async function register(): Promise<string> {
  const res = await SELF.fetch("https://example.com/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "A",
      email: "mcp-http@example.com",
      password,
    }),
  });
  expect(res.status).toBe(200);
  return sessionCookieOf(res);
}

async function createToken(cookie: string): Promise<string> {
  const res = await SELF.fetch("https://example.com/api/actions/token.create", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: "agent" }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

function rpc(
  token: string,
  method: string,
  params: unknown,
  id = 1,
): Promise<Response> {
  return SELF.fetch("https://example.com/api/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

/** Split the first text content block out of a tools/call result. */
function firstText(result: Record<string, unknown>): string {
  const [content] = result.content as Array<{ type: string; text?: string }>;
  return content?.text ?? "";
}

let cookie = "";
let token = "";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);

  await db.delete(trustPolicies);
  await db.delete(auditLogs);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(apiTokens);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);

  cookie = await register();
  token = await createToken(cookie);
});

describe("POST /api/mcp", () => {
  it("requires authentication", async () => {
    const res = await SELF.fetch("https://example.com/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("is POST-only and offers no SSE stream", async () => {
    const res = await SELF.fetch("https://example.com/api/mcp", {
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("initialize returns the stdio server identity and instructions", async () => {
    const res = await rpc(token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    expect(res.status).toBe(200);

    const body = (await res.json()) as JsonRpcResponse;
    expect(body).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        capabilities: { tools: {} },
        serverInfo: { name: "trafficlab", version: "1.0.0" },
      },
    });
    expect(body.result?.instructions).toContain(
      "TrafficLab exposes one tool per action",
    );
  });

  it("notifications/initialized is accepted without a JSON-RPC response", async () => {
    const res = await SELF.fetch("https://example.com/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });

    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("tools/list is generated from the catalog with sessionOnly actions filtered", async () => {
    const catalogRes = await SELF.fetch(
      "https://example.com/api/actions-catalog",
      { headers: { cookie } },
    );
    expect(catalogRes.status).toBe(200);
    const catalog = (await catalogRes.json()) as CatalogEntry[];
    const exposed = catalog.filter((entry) => !entry.sessionOnly);

    const res = await rpc(token, "tools/list", {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonRpcResponse;
    const tools = body.result?.tools as Array<{
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
    }>;

    // Same generation rule as stdio: action name with dots → underscores.
    expect(tools.map((tool) => tool.name)).toEqual(
      exposed.map((entry) => entry.name.replaceAll(".", "_")),
    );
    expect(tools.map((tool) => tool.name)).not.toContain("token_create");

    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const entry of exposed) {
      const tool = byName.get(entry.name.replaceAll(".", "_"));
      expect(tool).toBeDefined();
      expect(tool?.description).toContain(entry.description);
      expect(tool?.description).toContain("Role requirement");
      // The published JSON Schema is forwarded verbatim, not re-derived.
      expect(tool?.inputSchema).toEqual(entry.inputSchema);
    }
  });

  it("tools/call runs the action and returns its JSON result", async () => {
    const res = await rpc(token, "tools/call", {
      name: "layer_list",
      arguments: {},
    });
    expect(res.status).toBe(200);

    const body = (await res.json()) as JsonRpcResponse;
    expect(body.result?.isError).not.toBe(true);
    expect(JSON.parse(firstText(body.result!))).toEqual([]);
  });

  it("tools/call maps a domain error to an isError result", async () => {
    const res = await rpc(token, "tools/call", {
      name: "layer_get",
      arguments: { id: "missing" },
    });

    const body = (await res.json()) as JsonRpcResponse;
    expect(body.result?.isError).toBe(true);
    expect(firstText(body.result!)).toBe("error: not_found (HTTP 404)");
  });

  it("a token calling a confirm action gets trust_requires_human", async () => {
    const res = await rpc(token, "tools/call", {
      name: "layer_create",
      arguments: { name: "blocked" },
    });

    const body = (await res.json()) as JsonRpcResponse;
    expect(body.result?.isError).toBe(true);
    expect(firstText(body.result!)).toContain("trust_requires_human");
    expect(firstText(body.result!)).toContain("HTTP 403");

    // The handler never ran: no layer exists.
    const list = await rpc(token, "tools/call", {
      name: "layer_list",
      arguments: {},
    });
    const listBody = (await list.json()) as JsonRpcResponse;
    expect(JSON.parse(firstText(listBody.result!))).toEqual([]);
  });

  it("unknown methods return JSON-RPC -32601", async () => {
    const res = await rpc(token, "tools/nope", {});

    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error?.code).toBe(-32601);
  });

  it("tools/call hides an unexpected internal fault behind a generic error", async () => {
    // Force a DB fault: with the table gone, layer.list throws a
    // DrizzleQueryError whose message carries the SQL text (and bind params in
    // the wrapped cause). The hosted transport must not hand that to the token
    // holder the way the REST surface already refuses to.
    await env.DB.prepare("DROP TABLE layers").run();

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await rpc(token, "tools/call", {
        name: "layer_list",
        arguments: {},
      });
      expect(res.status).toBe(200);

      const body = (await res.json()) as JsonRpcResponse;
      expect(body.result?.isError).toBe(true);
      const text = firstText(body.result!);
      expect(text).toBe("error: internal_server_error");
      expect(text).not.toContain("layers");
      expect(text).not.toContain("select");

      // Operators still get the sanitized failure in the logs.
      const logged = errorSpy.mock.calls
        .map((call) =>
          call
            .map((arg) =>
              typeof arg === "string" ? arg : JSON.stringify(arg),
            )
            .join(" "),
        )
        .join("\n");
      expect(logged).toContain("layers");
    } finally {
      errorSpy.mockRestore();
    }
  });
});
