/**
 * Minimal structural Web Crypto accessor for core modules that must type-check
 * under both Node and `@cloudflare/workers-types` (which does not declare
 * `crypto` on `typeof globalThis`). Hash bytes are produced by the runtime's
 * Web Crypto implementation; behavior is unchanged.
 */

export interface WebCryptoSha256 {
  subtle: {
    digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer>;
  };
}

export function getWebCrypto(): WebCryptoSha256 {
  const api = (globalThis as unknown as { crypto?: WebCryptoSha256 }).crypto;
  if (api === undefined) throw new Error("Web Crypto is unavailable");
  return api;
}

/** Lowercase hex SHA-256 of `data`, via Web Crypto. */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await getWebCrypto().subtle.digest("SHA-256", data);
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}
