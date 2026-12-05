import { Hono } from "hono";
import { z } from "zod";
import { listActions } from "../actions";
import { requireAuth, type AppEnv } from "../middleware/auth";

export interface ActionCatalogEntry {
  name: string;
  description: string;
  /** The action's zod input schema, converted for MCP tool registration. */
  inputSchema: Record<string, unknown>;
  /** True when only a live session (never an API token) may call the action. */
  sessionOnly: boolean;
}

/**
 * Serialize the action registry for the generated MCP server.
 *
 * The catalog is intentionally limited to what an MCP client needs to build
 * tools: name, description, JSON Schema, and the session-only flag. Handlers,
 * permissions, and audit policy stay in the Worker.
 */
export const catalogRoutes = new Hono<AppEnv>();

catalogRoutes.get("/", requireAuth, (c) => {
  const catalog: ActionCatalogEntry[] = listActions().map((action) => ({
    name: action.name,
    description: action.description,
    inputSchema: z.toJSONSchema(action.input, {
      io: "input",
    }) as Record<string, unknown>,
    sessionOnly:
      action.permission.kind === "role" &&
      action.permission.sessionOnly === true,
  }));
  return c.json(catalog);
});
