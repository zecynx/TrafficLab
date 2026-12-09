import { Hono } from "hono";
import type { Context } from "hono";
import { ActionError, dispatchAction } from "../actions";
import { coreConfigFromEnv } from "../adapters/core-config";
import { createDb } from "../db/client";
import { isDemoGuarded } from "../demo/gate";
import { sanitizeError } from "../errors";
import { requireAuth, type AppEnv } from "../middleware/auth";
import {
  buildActionCatalog,
  type ActionCatalogEntry,
} from "../routes/catalog";

/** Kept in sync with the stdio server (`packages/mcp/src/server.ts`). */
const SERVER_NAME = "trafficlab";
const SERVER_VERSION = "0.2.0";

/**
 * Server-level guidance sent to every MCP client during initialization. The
 * hosted transport mirrors the stdio server's semantics; the text is duplicated
 * rather than imported so the Worker stays independent of the Node package.
 */
export const INSTRUCTIONS = `TrafficLab exposes one tool per action in its command layer. Tool names are action names with dots replaced by underscores (for example assignment.assign becomes assignment_assign). Input schemas are the action's published JSON Schema.

Every call is authorized by the Worker using the configured API token's identity, role, and tenant. Tool descriptions carry the role requirement; a 403 forbidden response means the token's role is insufficient. Session-only actions are not exposed here because they require a live browser session rather than an API token.`;

/** Fallback when a client omits `protocolVersion` from `initialize`. */
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

interface ToolResult {
  isError?: true;
  content: Array<{ type: "text"; text: string }>;
}

/** MCP tool names cannot contain dots, so map `token.create` → `token_create`. */
export function toolName(actionName: string): string {
  return actionName.replaceAll(".", "_");
}

/** Pinned M6 copy: confirmed actions cannot be run by an API token. */
export const TRUST_REQUIRES_HUMAN_NOTE =
  "Requires human confirmation (trust policy): calls via API token are rejected with trust_requires_human unless the tenant sets this action to auto.";

function describeAction(action: ActionCatalogEntry): string {
  const trust = action.requiresHuman
    ? `\n\n${TRUST_REQUIRES_HUMAN_NOTE}`
    : "";
  return `${action.description}\n\nRole requirement: TrafficLab enforces the action's role server-side; a token without a sufficient role receives 403 forbidden.${trust}`;
}

function toToolResult(data: unknown): ToolResult {
  const text = JSON.stringify(data, null, 2) ?? String(data);
  return { content: [{ type: "text", text }] };
}

/** `instanceof` can fail across duplicate bundles; fall back to the name. */
function isActionError(err: unknown): err is ActionError {
  return (
    err instanceof ActionError ||
    (err as { name?: string } | null)?.name === "ActionError"
  );
}

/**
 * Mirror the stdio client's `toErrorResult`: domain errors carry their code and
 * HTTP status, timeouts collapse to a stable token, and anything else is an
 * unexpected internal fault. Handlers run in-process here, so a raw
 * `network_error` would only mislabel the fault and leak internals (for example
 * Drizzle SQL and bind params) to the token holder. Sanitize the log like the
 * REST `onError` does and hand the client a stable generic token. All become
 * `isError: true` tool results, not JSON-RPC protocol errors, so the connection
 * stays usable.
 */
function toErrorResult(err: unknown): ToolResult {
  if (isActionError(err)) {
    const issues =
      err.issues === undefined
        ? ""
        : `\nissues: ${JSON.stringify(err.issues, null, 2)}`;
    return errorResult(`error: ${err.code} (HTTP ${err.status})${issues}`);
  }

  if (isTimeoutError(err)) {
    return errorResult("error: timeout");
  }

  console.error(sanitizeError(err));
  return errorResult("error: internal_server_error");
}

function errorResult(text: string): ToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function isTimeoutError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("name" in err)) {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcResult(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function rpcError(id: unknown, code: number, message: string): Response {
  return Response.json({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });
}

/** Notifications get no JSON-RPC response body (202 Accepted). */
function accepted(): Response {
  return new Response(null, { status: 202 });
}

function initializeResult(params: Record<string, unknown>): unknown {
  const requested = params.protocolVersion;
  return {
    protocolVersion:
      typeof requested === "string" ? requested : DEFAULT_PROTOCOL_VERSION,
    capabilities: { tools: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    instructions: INSTRUCTIONS,
  };
}

async function listTools(
  env: AppEnv["Bindings"],
  tenantId: string,
): Promise<unknown> {
  const catalog = await buildActionCatalog(env, tenantId);
  return {
    tools: catalog
      .filter((action) => !action.sessionOnly)
      .map((action) => ({
        name: toolName(action.name),
        description: describeAction(action),
        // The catalog schema is already JSON Schema; it is forwarded verbatim.
        inputSchema: action.inputSchema,
      })),
  };
}

async function callTool(
  c: Context<AppEnv>,
  id: unknown,
  params: Record<string, unknown>,
): Promise<Response> {
  const requestedName = params.name;
  if (typeof requestedName !== "string") {
    return rpcError(id, INVALID_PARAMS, "Invalid params: tool name is required");
  }

  const actor = c.get("actor");
  if (actor === undefined) return c.json({ error: "unauthorized" }, 401);

  // Resolve against the same generated catalog stdio uses, so session-only
  // actions stay unreachable even if a client guesses their tool name.
  const catalog = await buildActionCatalog(c.env, actor.tenantId);
  const action = catalog.find(
    (entry) => !entry.sessionOnly && toolName(entry.name) === requestedName,
  );
  if (action === undefined) {
    return rpcError(id, METHOD_NOT_FOUND, `Unknown tool: ${requestedName}`);
  }

  const args = isObject(params.arguments) ? params.arguments : {};
  try {
    // Same vandalism guard as the REST command layer. A session cookie is an
    // accepted MCP credential, so without this a demo visitor could run
    // destructive tools through the transport. Throwing keeps the denial on
    // the existing domain-error envelope (`error: <code> (HTTP <status>)`).
    if (
      await isDemoGuarded(
        coreConfigFromEnv(c.env),
        createDb(c.env),
        actor,
        action.name,
      )
    ) {
      throw new ActionError(403, "demo_guarded");
    }

    const output = await dispatchAction(
      {
        db: createDb(c.env),
        kv: c.env.SESSIONS,
        eventsQueue: c.env.EVENTS_QUEUE,
      },
      actor,
      action.name,
      args,
    );
    return rpcResult(id, toToolResult(output));
  } catch (error) {
    return rpcResult(id, toErrorResult(error));
  }
}

export const mcpRoutes = new Hono<AppEnv>();

mcpRoutes.post("/", requireAuth, async (c) => {
  const actor = c.get("actor");
  if (actor === undefined) return c.json({ error: "unauthorized" }, 401);

  let payload: unknown;
  try {
    payload = await c.req.json();
  } catch {
    return rpcError(null, PARSE_ERROR, "Parse error");
  }

  if (
    !isObject(payload) ||
    payload.jsonrpc !== "2.0" ||
    typeof payload.method !== "string"
  ) {
    const id = isObject(payload) ? payload.id : null;
    return rpcError(id, INVALID_REQUEST, "Invalid Request");
  }

  const id = payload.id;
  // JSON-RPC notifications omit `id` entirely and must not receive a response.
  const isNotification = !Object.prototype.hasOwnProperty.call(payload, "id");
  const params = isObject(payload.params) ? payload.params : {};

  switch (payload.method) {
    case "initialize":
      return rpcResult(id ?? null, initializeResult(params));

    case "notifications/initialized":
      return accepted();

    case "tools/list":
      return rpcResult(id ?? null, await listTools(c.env, actor.tenantId));

    case "tools/call":
      return callTool(c, id ?? null, params);

    default:
      if (isNotification) return accepted();
      return rpcError(
        id ?? null,
        METHOD_NOT_FOUND,
        `Method not found: ${payload.method}`,
      );
  }
});

// This endpoint is POST-only and offers no SSE stream, so every other method
// gets the MCP-specified 405 instead of a misleading 404.
mcpRoutes.all("/", (c) => c.text("Method Not Allowed", 405, { Allow: "POST" }));
