/**
 * TrafficLab deterministic bucketing hash — the product's core contract.
 *
 * Input:   `${unitId}:${layerId}:${salt}` encoded as UTF-8, with no escaping,
 *          trimming, or normalization. The separator colons are literal, so a
 *          unitId that itself contains `:` participates verbatim.
 * Digest:  SHA-256, rendered as lowercase hex.
 * Bucket:  first 8 hex chars -> unsigned 32-bit integer -> mod 10000,
 *          yielding an integer in [0, 10000).
 *
 * See docs/bucketing-spec.md and bucketing-vectors/v1.json. This module must
 * keep using Web Crypto only: no Node builtins, because it runs on Workers.
 */

const BUCKET_COUNT = 10_000;
const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Map a unit to its bucket within a layer's 10000-bucket space.
 *
 * Pure and stateless: identical inputs always produce the same bucket on every
 * runtime. `salt` is a layer-level property (16 hex chars) generated when the
 * layer is created.
 */
export async function bucketFor(unitId: string, layerId: string, salt: string): Promise<number> {
  const input = `${unitId}:${layerId}:${salt}`;
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  const hex = toHex(new Uint8Array(digest));
  const prefix = Number.parseInt(hex.slice(0, 8), 16);
  return prefix % BUCKET_COUNT;
}
