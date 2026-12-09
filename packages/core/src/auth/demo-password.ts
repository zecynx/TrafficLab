/**
 * Demo-only password hasher. WebCrypto PBKDF2-SHA256 so it runs unchanged in
 * Node 22 and Cloudflare Workers without native modules. Production
 * environments keep Argon2; this format is intentionally cheap and must only
 * be used when `DEMO_MODE=true`.
 */

import type { PasswordHasher } from "../ports";

const SCHEME = "pbkdf2-sha256";
const ITERATIONS = 1000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const HASH_PATTERN =
  /^pbkdf2-sha256\$1000\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;

function bytesToBase64Url(bytes: Uint8Array): string {
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;

  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");

  try {
    const binary = atob(padded);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

async function derive(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS },
    key,
    HASH_BYTES * 8,
  );
  return new Uint8Array(bits);
}

/** Constant-time byte comparison so verification does not leak a prefix. */
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/** Creates the lightweight demo-only password hasher. */
export function createDemoPasswordHasher(): PasswordHasher {
  return {
    async hash(password: string): Promise<string> {
      const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
      const hash = await derive(password, salt);
      return `${SCHEME}$${ITERATIONS}$${bytesToBase64Url(salt)}$${bytesToBase64Url(hash)}`;
    },

    async verify(hash: string, password: string): Promise<boolean> {
      const match = HASH_PATTERN.exec(hash);
      if (!match) return false;

      const salt = base64UrlToBytes(match[1]);
      const expected = base64UrlToBytes(match[2]);
      if (!salt || !expected) return false;
      if (salt.length !== SALT_BYTES || expected.length !== HASH_BYTES) {
        return false;
      }

      const actual = await derive(password, salt);
      return equalBytes(actual, expected);
    },
  };
}
