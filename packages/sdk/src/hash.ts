/**
 * TrafficLab bucketing hash — an independent implementation of
 * docs/bucketing-spec.md.
 *
 * This module intentionally shares no code with the TrafficLab Worker. Both
 * implementations are pinned to the same frozen vectors in
 * bucketing-vectors/v1.json, which is the cross-implementation contract.
 *
 * Input:   `${unitId}:${layerId}:${salt}` encoded as UTF-8, no escaping,
 *          trimming, normalization, or case folding.
 * Digest:  SHA-256 (32 bytes).
 * Bucket:  first 8 lowercase hex chars -> unsigned 32-bit integer -> mod 10000.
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
 * Map a unit to its bucket in a layer's `[0, 10000)` bucket space.
 *
 * Pure and stateless: identical inputs always produce the same bucket. Works
 * on Node >= 20 through the standard `globalThis.crypto.subtle` Web Crypto API.
 */
export async function bucketFor(
  unitId: string,
  layerId: string,
  salt: string,
): Promise<number> {
  const input = `${unitId}:${layerId}:${salt}`;
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    encoder.encode(input),
  );
  const hex = toHex(new Uint8Array(digest));
  return Number.parseInt(hex.slice(0, 8), 16) % BUCKET_COUNT;
}
