import { DrizzleQueryError } from "drizzle-orm";

/**
 * `instanceof` can fail when duplicate copies of drizzle-orm are bundled
 * (worker + test runner), so fall back to the constructor name.
 */
function isDrizzleQueryError(err: unknown): err is DrizzleQueryError {
  if (err instanceof DrizzleQueryError) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { constructor?: { name?: string } }).constructor?.name ===
      "DrizzleQueryError"
  );
}

/**
 * Strip bind parameters from Drizzle query errors: they may contain token
 * hashes or other secrets. Rebuild the message without the `params: ...`
 * suffix and drop the `params` field entirely.
 */
export function sanitizeError(err: unknown): unknown {
  if (isDrizzleQueryError(err)) {
    return {
      name: err.constructor?.name ?? "DrizzleQueryError",
      message: `Failed query: ${err.query}`,
      query: err.query,
      cause: err.cause ? sanitizeError(err.cause) : undefined,
    };
  }
  return err;
}
