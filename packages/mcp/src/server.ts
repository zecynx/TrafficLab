import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { CatalogAction } from "./catalog.js";
import { ApiClient, ApiError } from "./client.js";
import type { McpConfig } from "./config.js";

const SERVER_NAME = "trafficlab";
const SERVER_VERSION = "0.1.0";

/**
 * Server-level guidance sent to every MCP client during initialization. Tools
 * are generated from the Worker catalog, so this only explains the shared
 * model: one tool per non-session-only action and server-side authorization.
 */
export const INSTRUCTIONS = `TrafficLab exposes one tool per action in its command layer. Tool names are action names with dots replaced by underscores (for example assignment.assign becomes assignment_assign). Input schemas are the action's published JSON Schema.

Every call is authorized by the Worker using the configured API token's identity, role, and tenant. Tool descriptions carry the role requirement; a 403 forbidden response means the token's role is insufficient. Session-only actions are not exposed here because they require a live browser session rather than an API token.`;

/** MCP tool names cannot contain dots, so map `token.create` → `token_create`. */
export function toolName(actionName: string): string {
  return actionName.replaceAll(".", "_");
}

/** Pinned M6 copy: confirmed actions cannot be run by an API token. */
export const TRUST_REQUIRES_HUMAN_NOTE =
  "Requires human confirmation (trust policy): calls via API token are rejected with trust_requires_human unless the tenant sets this action to auto.";

function describeAction(action: CatalogAction): string {
  const trust = action.requiresHuman
    ? `\n\n${TRUST_REQUIRES_HUMAN_NOTE}`
    : "";
  return `${action.description}\n\nRole requirement: TrafficLab enforces the action's role server-side; a token without a sufficient role receives 403 forbidden.${trust}`;
}

function toToolResult(data: unknown): CallToolResult {
  const text = JSON.stringify(data, null, 2) ?? String(data);
  return { content: [{ type: "text", text }] };
}

function toErrorResult(err: unknown): CallToolResult {
  if (err instanceof ApiError) {
    const issues =
      err.issues === undefined
        ? ""
        : `\nissues: ${JSON.stringify(err.issues, null, 2)}`;
    return errorResult(`error: ${err.code} (HTTP ${err.status})${issues}`);
  }

  if (isTimeoutError(err)) {
    return errorResult("error: timeout");
  }

  const message = err instanceof Error ? err.message : String(err);
  return errorResult(`error: network_error: ${message}`);
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function isTimeoutError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("name" in err)) {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * Builds an MCP server from a Worker action catalog.
 *
 * There is no handwritten tool list: every non-session-only action becomes a
 * tool, and each call is forwarded to `POST {apiPrefix}/actions/{name}` with
 * the configured Bearer token. The Worker remains the only authorization and
 * business-logic authority.
 */
export function buildServer(
  catalog: CatalogAction[],
  config: McpConfig,
): Server {
  const client = new ApiClient(config);
  const tools = new Map<string, CatalogAction>();
  for (const action of catalog) {
    if (action.sessionOnly) continue;
    tools.set(toolName(action.name), action);
  }

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...tools.values()].map(
      (action): Tool => ({
        name: toolName(action.name),
        description: describeAction(action),
        // The catalog schema is already JSON Schema; it is forwarded verbatim.
        inputSchema: action.inputSchema as unknown as Tool["inputSchema"],
      }),
    ),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const action = tools.get(request.params.name);
    if (action === undefined) {
      throw new McpError(
        ErrorCode.MethodNotFound,
        `Unknown tool: ${request.params.name}`,
      );
    }

    const args = request.params.arguments ?? {};
    try {
      const result = await client.request(
        "POST",
        `/actions/${encodeURIComponent(action.name)}`,
        { body: args },
      );
      return toToolResult(result);
    } catch (error) {
      return toErrorResult(error);
    }
  });

  return server;
}
