import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { argon2id, argon2Verify, setWASMModules } from "argon2-wasm-edge";
import type { PasswordHasher } from "@trafficlab/core/ports";

/** Same Argon2id parameters as the Cloudflare worker adapter. */
const ARGON2_PARAMS = {
  iterations: 3,
  memorySize: 65536,
  parallelism: 1,
  hashLength: 32,
} as const;

const SALT_LENGTH = 16;

const require = createRequire(import.meta.url);

/** The module shape `setWASMModules` expects, without pulling in DOM lib types. */
type WASMModule = Parameters<typeof setWASMModules>[0]["argon2WASM"];

/** Node's global WebAssembly, which the ES2022-only tsconfig does not type. */
const wasmRuntime = globalThis as unknown as {
  WebAssembly: { Module: new (bytes: Uint8Array) => WASMModule };
};

let wasmReady: Promise<void> | undefined;

/**
 * The worker gets compiled wasm modules from Wrangler. In Node we read the same
 * package assets from disk and compile them once per process.
 */
function moduleFromPackage(name: "argon2" | "blake2b"): WASMModule {
  const path = require.resolve(`argon2-wasm-edge/wasm/${name}.wasm`);
  return new wasmRuntime.WebAssembly.Module(fs.readFileSync(path));
}

function ensureWASM(): Promise<void> {
  wasmReady ??= setWASMModules({
    argon2WASM: moduleFromPackage("argon2"),
    blake2bWASM: moduleFromPackage("blake2b"),
  });
  return wasmReady;
}

/** Hash a password with Argon2id, returning a self-describing encoded hash. */
export async function hashPassword(password: string): Promise<string> {
  await ensureWASM();
  const salt = new Uint8Array(randomBytes(SALT_LENGTH));
  return argon2id({
    ...ARGON2_PARAMS,
    password,
    salt,
    outputType: "encoded",
  });
}

/** Check a password against an encoded Argon2id hash. */
export async function verifyPassword(
  hash: string,
  password: string,
): Promise<boolean> {
  await ensureWASM();
  try {
    return await argon2Verify({ hash, password });
  } catch {
    return false;
  }
}

/** Build the core `PasswordHasher` port backed by Node's Argon2-WASM adapter. */
export function createPasswordHasher(): PasswordHasher {
  return { hash: hashPassword, verify: verifyPassword };
}
