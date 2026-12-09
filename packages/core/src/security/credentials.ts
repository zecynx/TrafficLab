// AES-256-GCM credential encryption. WebCrypto only: this module must run
// unchanged in Node 22, Cloudflare Workers and browsers.
//
// Stored format: enc:v1:<base64(iv)>:<base64(ciphertext + GCM tag)>
// The version prefix leaves room for future key/algorithm rotation.

import {
  CredentialDecryptionError,
  CredentialFormatError,
  CredentialKeyInvalidError,
  CredentialKeyMissingError,
} from "./errors";

export const CREDENTIAL_FORMAT_PREFIX = "enc:v1:";
export const CREDENTIAL_KEY_BYTES = 32;
export const CREDENTIAL_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeKeyMaterial(raw: string): Uint8Array<ArrayBuffer> {
  if (HEX_KEY_RE.test(raw)) {
    const bytes = new Uint8Array(CREDENTIAL_KEY_BYTES);
    for (let i = 0; i < CREDENTIAL_KEY_BYTES; i++) {
      bytes[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }

  if (BASE64_KEY_RE.test(raw)) {
    const bytes = base64ToBytes(raw);
    if (bytes && bytes.length === CREDENTIAL_KEY_BYTES) return bytes;
  }

  // Never echo the supplied material: it is (attempted) key material.
  throw new CredentialKeyInvalidError();
}

/** Imports raw key material. Missing/empty values throw
 *  `CredentialKeyMissingError`; malformed values throw
 *  `CredentialKeyInvalidError`. */
export async function importCredentialKey(
  raw: string | undefined,
): Promise<CryptoKey> {
  if (raw === undefined || raw.trim() === "") {
    throw new CredentialKeyMissingError();
  }
  const bytes = decodeKeyMaterial(raw.trim());
  try {
    return await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]);
  } catch {
    throw new CredentialKeyInvalidError();
  }
}

/** Loads `env.CREDENTIAL_KEY` when configured; returns `null` when absent.
 *  This preserves the QJ/CL "fail closed at the call site" contract while
 *  still surfacing malformed keys as errors. */
export async function loadCredentialKey(env: {
  CREDENTIAL_KEY?: string;
}): Promise<CryptoKey | null> {
  const raw = env.CREDENTIAL_KEY;
  if (raw === undefined || raw === "") return null;
  // `await` here (rather than returning the promise) keeps rejection tracking
  // inside this async function for test runners that watch unhandled
  // rejections.
  return await importCredentialKey(raw);
}

async function resolveKey(key: CryptoKey | string): Promise<CryptoKey> {
  if (typeof key === "string") return await importCredentialKey(key);
  return key;
}

/** Encrypts a plaintext with a fresh 96-bit IV. Accepts an imported
 *  `CryptoKey` (preferred for repeated use) or raw key material. */
export async function encryptCredential(
  key: CryptoKey | string,
  plaintext: string,
): Promise<string> {
  const cryptoKey = await resolveKey(key);
  const iv = crypto.getRandomValues(new Uint8Array(CREDENTIAL_IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    cryptoKey,
    new TextEncoder().encode(plaintext),
  );
  return `${CREDENTIAL_FORMAT_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(
    new Uint8Array(ciphertext),
  )}`;
}

/** Decrypts a stored credential in memory. Tampering, a rotated key or a
 *  malformed envelope fail closed without echoing input. */
export async function decryptCredential(
  key: CryptoKey | string,
  stored: string,
): Promise<string> {
  const cryptoKey = await resolveKey(key);

  if (typeof stored !== "string" || !stored.startsWith(CREDENTIAL_FORMAT_PREFIX)) {
    throw new CredentialFormatError();
  }

  const body = stored.slice(CREDENTIAL_FORMAT_PREFIX.length);
  const separator = body.indexOf(":");
  if (separator === -1) throw new CredentialFormatError();

  const iv = base64ToBytes(body.slice(0, separator));
  const ciphertext = base64ToBytes(body.slice(separator + 1));
  if (
    !iv ||
    !ciphertext ||
    iv.length !== CREDENTIAL_IV_BYTES ||
    ciphertext.length < GCM_TAG_BYTES
  ) {
    throw new CredentialFormatError();
  }

  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      cryptoKey,
      ciphertext,
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    // Wrong key or tampered ciphertext: never leak details or input.
    throw new CredentialDecryptionError();
  }
}

/** Structural check for the `enc:v1:` envelope, without the key. */
export function isEncrypted(value: string): boolean {
  if (typeof value !== "string" || !value.startsWith(CREDENTIAL_FORMAT_PREFIX)) {
    return false;
  }
  const parts = value.slice(CREDENTIAL_FORMAT_PREFIX.length).split(":");
  if (parts.length !== 2) return false;
  const iv = base64ToBytes(parts[0] ?? "");
  const payload = base64ToBytes(parts[1] ?? "");
  return iv !== null &&
    payload !== null &&
    iv.length === CREDENTIAL_IV_BYTES &&
    payload.length >= GCM_TAG_BYTES;
}

/** Masks a stored auth config before returning it to a client. */
export function maskAuthConfig(auth: {
  type: string;
  name: string;
  value: string;
}): { type: string; name: string; value: string } {
  return {
    type: auth.type,
    name: auth.name,
    value: auth.type === "none" ? "" : "••••",
  };
}

/** Imports the key once and returns bound encrypt/decrypt helpers. */
export async function createCredentialCipher(raw: string): Promise<{
  encrypt(plaintext: string): Promise<string>;
  decrypt(stored: string): Promise<string>;
}> {
  const key = await importCredentialKey(raw);
  return {
    encrypt: (plaintext) => encryptCredential(key, plaintext),
    decrypt: (stored) => decryptCredential(key, stored),
  };
}
