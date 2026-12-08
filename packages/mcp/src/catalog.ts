import { ApiClient } from "./client.js";
import type { McpConfig } from "./config.js";

/** One action as published by `GET {apiPrefix}/actions-catalog`. */
export interface CatalogAction {
  name: string;
  description: string;
  /** JSON Schema produced by the worker from the action's zod input. */
  inputSchema: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
  /** Session-only actions cannot be called with an API token, so MCP omits them. */
  sessionOnly: boolean;
  /** The action's built-in trust mode, before tenant overrides. */
  trustDefault: "auto" | "confirm";
  /** True when the caller's tenant must satisfy this action with a human. */
  requiresHuman: boolean;
}

/** Fetches the worker action catalog that drives MCP tool generation. */
export async function fetchCatalog(
  config: McpConfig,
): Promise<CatalogAction[]> {
  const catalog = await new ApiClient(config).request<unknown>(
    "GET",
    "/actions-catalog",
  );
  if (!Array.isArray(catalog)) {
    throw new Error("invalid action catalog: expected an array");
  }
  return catalog as CatalogAction[];
}
