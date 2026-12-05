import type { ActionDef } from "./types";

const actions = new Map<string, ActionDef>();

/**
 * Register an action. A duplicate name replaces the previous definition.
 *
 * Generic over the input/output types so concrete `ActionDef<I, O>` values
 * can be registered without a cast at the call site; internally they are
 * erased to `ActionDef<unknown, unknown>` for uniform dispatch.
 */
export function registerAction<I, O>(def: ActionDef<I, O>): void {
  actions.set(def.name, def as unknown as ActionDef);
}

export function getAction(name: string): ActionDef | undefined {
  return actions.get(name);
}

/** Actions without `handler`/`audit`, for the M2 MCP tool generator. */
export function listActions(): Pick<
  ActionDef,
  "name" | "description" | "permission" | "trustDefault" | "input"
>[] {
  return [...actions.values()].map(({ name, description, permission, trustDefault, input }) => ({
    name,
    description,
    permission,
    trustDefault,
    input,
  }));
}
