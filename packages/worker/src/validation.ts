import { zValidator as honoZValidator } from "@hono/zod-validator";
import type { ValidationTargets } from "hono";
import type { ZodType } from "zod";

/**
 * The single validation entry point. Routes import `zValidator` from here
 * (never from `@hono/zod-validator`) so every validation failure uses the
 * project's error envelope: `400 { error: "invalid_params", issues }`.
 */
export function zValidator<
  Target extends keyof ValidationTargets,
  Schema extends ZodType,
>(target: Target, schema: Schema) {
  return honoZValidator(target, schema, (result, c) => {
    if (!result.success) {
      return c.json(
        { error: "invalid_params", issues: result.error.issues },
        400,
      );
    }
  });
}
