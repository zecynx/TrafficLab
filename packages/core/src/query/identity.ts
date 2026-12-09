/**
 * Query identity — the cross-runtime, versioned key for a raw search query.
 *
 * This ports the Phase 0 contract (`contracts/search/query-identity.md`) into
 * `packages/core`. Normalization and hashing must stay byte-for-byte compatible
 * with `query-identity-vectors.json`; any behavioral change is a breaking
 * contract change and requires a `QUERY_IDENTITY_VERSION` bump.
 *
 * Web Crypto only: this module runs on Workers as well as Node, so it must not
 * import `node:crypto`.
 */

export const QUERY_IDENTITY_VERSION = 1;

const encoder = new TextEncoder();

/**
 * NFKC → trim → collapse whitespace → lowercase.
 *
 * Throws `TypeError` for non-string input, matching the Phase 0 reference.
 */
export function normalizeQuery(value: string): string {
  if (typeof value !== "string") throw new TypeError("query must be a string");
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * SHA-256 of the UTF-8 encoded normalized query, rendered as 64 lowercase hex
 * characters. Empty and whitespace-only input both hash the empty string.
 */
export async function queryHash(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoder.encode(normalizeQuery(value)));
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}
