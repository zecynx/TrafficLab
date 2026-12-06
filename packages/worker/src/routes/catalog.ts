import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { listActions } from "../actions";
import { createDb } from "../db/client";
import { trustPolicies } from "../db/schema";
import type { Env } from "../env";
import { requireAuth, type AppEnv } from "../middleware/auth";

export interface ActionCatalogEntry {
  name: string;
  description: string;
  /** The action's zod input schema, converted for MCP tool registration. */
  inputSchema: Record<string, unknown>;
  /** True when only a live session (never an API token) may call the action. */
  sessionOnly: boolean;
  /** The action's built-in trust mode, before tenant overrides. */
  trustDefault: "auto" | "confirm";
  /** True when the caller's tenant must satisfy this action with a human. */
  requiresHuman: boolean;
}

/**
 * Serialize the action registry for any MCP surface (the catalog endpoint, the
 * hosted HTTP transport, and the generated stdio server).
 *
 * The catalog is intentionally limited to what an MCP client needs to build
 * tools: name, description, JSON Schema, the session-only flag, and the
 * tenant-effective trust metadata. Handlers, permissions, and audit policy
 * stay in the Worker.
 */
export async function buildActionCatalog(
  env: Env,
  tenantId: string,
): Promise<ActionCatalogEntry[]> {
  // Resolve every tenant override in one query, then fall back per action to
  // that action's built-in default (the same rule as `resolveTrust`).
  const overrides = await createDb(env)
    .select({ action: trustPolicies.action, mode: trustPolicies.mode })
    .from(trustPolicies)
    .where(eq(trustPolicies.tenantId, tenantId));
  const overridesByAction = new Map(
    overrides.map((row) => [row.action, row.mode]),
  );

  return listActions().map((action) => {
    const effectiveTrust =
      overridesByAction.get(action.name) ?? action.trustDefault;
    return {
      name: action.name,
      description: action.description,
      inputSchema: z.toJSONSchema(action.input, {
        io: "input",
      }) as Record<string, unknown>,
      sessionOnly:
        action.permission.kind === "role" &&
        action.permission.sessionOnly === true,
      trustDefault: action.trustDefault,
      requiresHuman: effectiveTrust === "confirm",
    };
  });
}

export const catalogRoutes = new Hono<AppEnv>();

catalogRoutes.get("/", requireAuth, async (c) => {
  const actor = c.get("actor");
  if (actor === undefined) return c.json({ error: "unauthorized" }, 401);

  return c.json(await buildActionCatalog(c.env, actor.tenantId));
});
