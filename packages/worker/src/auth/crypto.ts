import { argon2id, argon2Verify, setWASMModules } from "argon2-wasm-edge";
// @ts-expect-error -- Workers compiles .wasm imports into WebAssembly.Module values.
import argon2WASM from "argon2-wasm-edge/wasm/argon2.wasm";
// @ts-expect-error -- Workers compiles .wasm imports into WebAssembly.Module values.
import blake2bWASM from "argon2-wasm-edge/wasm/blake2b.wasm";

/** Prefix carried by every plaintext API token. */
export const API_TOKEN_PREFIX = "tl_";

const ARGON2_PARAMS = {
  iterations: 3,
  memorySize: 65536,
  parallelism: 1,
  hashLength: 32,
} as const;

const SALT_LENGTH = 16;
const TOKEN_LENGTH = 32;

let wasmReady: Promise<void> | undefined;

/**
 * Inject the Argon2/BLAKE2b WASM modules once. Workers cannot fetch them at
 * runtime, so the library needs the compiled modules handed to it explicitly.
 */
function ensureWASM(): Promise<void> {
  wasmReady ??= setWASMModules({ argon2WASM, blake2bWASM });
  return wasmReady;
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Hash a password with Argon2id, returning a self-describing encoded hash. */
export async function hashPassword(password: string): Promise<string> {
  await ensureWASM();
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  return argon2id({
    ...ARGON2_PARAMS,
    password,
    salt,
    outputType: "encoded",
  });
}

/** Check a password against an encoded Argon2id hash. */
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  await ensureWASM();
  try {
    return await argon2Verify({ hash, password });
  } catch {
    return false;
  }
}

/** Generate a 32-byte random token as 64 lowercase hex characters. */
export function generateToken(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(TOKEN_LENGTH)));
}

/** Hash an API token with SHA-256, returning 64 lowercase hex characters. */
export async function hashApiToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return toHex(new Uint8Array(digest));
}
