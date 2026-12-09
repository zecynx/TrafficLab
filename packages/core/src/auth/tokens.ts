/**
 * API-token helpers. Dependency-free WebCrypto so they run unchanged in
 * Node 22, Cloudflare Workers and browsers.
 */

/** Prefix carried by every plaintext API token. */
export const API_TOKEN_PREFIX = "tl_";

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Generates `byteLength` random bytes as lowercase hex. Defaults to 32 bytes
 *  (64 hex characters), the matrix's API-token format. */
export function generateToken(byteLength = 32): string {
  if (!Number.isInteger(byteLength) || byteLength <= 0) {
    throw new RangeError("byteLength must be a positive integer");
  }
  return bytesToHex(crypto.getRandomValues(new Uint8Array(byteLength)));
}

/** SHA-256 hex digest of an API token. Only the digest should ever be
 *  persisted. */
export async function hashApiToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return bytesToHex(new Uint8Array(digest));
}

/** Creates a prefixed API token and its non-secret display prefix.
 *  `displayPrefix` is the prefix plus the first 7 hex characters, matching
 *  the matrix's existing `qj_` / `tl_` / `cl_` display convention. */
export function createApiToken(
  prefix: string,
  byteLength = 32,
): { token: string; displayPrefix: string } {
  const token = `${prefix}${generateToken(byteLength)}`;
  return {
    token,
    displayPrefix: token.slice(0, Math.min(token.length, prefix.length + 7)),
  };
}
