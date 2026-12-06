// Credential encryption for sister-project link tokens.
//
// Workers have no Node `crypto` module, so this uses Web Crypto only. The
// stored format is versioned to leave room for a future algorithm:
//   enc:v1:<base64(iv)>:<base64(ciphertext + GCM tag)>
//
// The key is the `CREDENTIAL_KEY` secret: either 64 hex characters or 44
// base64 characters that decode to exactly 32 bytes (AES-256). Missing key
// material fails closed with `CredentialKeyMissingError`; callers map that to
// `503 encryption_not_configured`. Key material, plaintext tokens and decoded
// values must never appear in errors, logs or stored rows.
//
// Decryption is in-memory only: callers receive the plaintext for the single
// outbound request and must not persist or log it.

const CREDENTIAL_PREFIX = "enc:v1:";
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

/**
 * Thrown when no `CREDENTIAL_KEY` is configured. This is deliberately a
 * distinct type so action handlers can map it to `503 encryption_not_configured`
 * instead of a generic server error.
 */
export class CredentialKeyMissingError extends Error {
  constructor() {
    super("CREDENTIAL_KEY is not configured");
    this.name = "CredentialKeyMissingError";
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Decodes hex/base64 key material into 32 raw bytes without echoing it. */
function decodeKeyMaterial(raw: string): Uint8Array {
  if (HEX_KEY_PATTERN.test(raw)) {
    const bytes = new Uint8Array(KEY_BYTES);
    for (let i = 0; i < KEY_BYTES; i += 1) {
      bytes[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }

  if (BASE64_KEY_PATTERN.test(raw)) {
    try {
      const bytes = base64ToBytes(raw);
      if (bytes.length === KEY_BYTES) return bytes;
    } catch {
      // Fall through to the generic malformed-key error.
    }
  }

  // Never include `raw` (attempted key material) in the message.
  throw new Error(
    "CREDENTIAL_KEY must be 64 hex characters or 44 base64 characters encoding 32 bytes",
  );
}

async function importCredentialKey(key: string): Promise<CryptoKey> {
  if (typeof key !== "string" || key.trim() === "") {
    throw new CredentialKeyMissingError();
  }

  const bytes = decodeKeyMaterial(key.trim());
  try {
    return await crypto.subtle.importKey(
      "raw",
      bytes,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
  } catch {
    throw new Error("CREDENTIAL_KEY could not be imported");
  }
}

/**
 * Encrypts a token with AES-256-GCM under a fresh 96-bit random IV.
 * Throws `CredentialKeyMissingError` when `key` is absent/empty.
 */
export async function encryptCredential(
  key: string,
  plaintext: string,
): Promise<string> {
  const cryptoKey = await importCredentialKey(key);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      cryptoKey,
      new TextEncoder().encode(plaintext),
    ),
  );
  return `${CREDENTIAL_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(ciphertext)}`;
}

/**
 * Decrypts a stored credential in memory. Tampered ciphertext or a rotated
 * key fails closed with a generic error that cannot leak the plaintext.
 * Throws `CredentialKeyMissingError` when `key` is absent/empty.
 */
export async function decryptCredential(
  key: string,
  ciphertext: string,
): Promise<string> {
  const cryptoKey = await importCredentialKey(key);

  if (typeof ciphertext !== "string" || !ciphertext.startsWith(CREDENTIAL_PREFIX)) {
    throw new Error("invalid encrypted credential");
  }

  const parts = ciphertext.slice(CREDENTIAL_PREFIX.length).split(":");
  if (parts.length !== 2) {
    throw new Error("invalid encrypted credential");
  }

  let iv: Uint8Array;
  let payload: Uint8Array;
  try {
    iv = base64ToBytes(parts[0]!);
    payload = base64ToBytes(parts[1]!);
  } catch {
    throw new Error("invalid encrypted credential");
  }

  if (iv.length !== IV_BYTES || payload.length < GCM_TAG_BYTES) {
    throw new Error("invalid encrypted credential");
  }

  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      cryptoKey,
      payload,
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    // Wrong key or tampered ciphertext: fail closed, do not leak details.
    throw new Error("credential decryption failed");
  }
}

/**
 * Structural check for the `enc:v1:` envelope. Used to keep plaintext from
 * being treated as ciphertext (and vice versa) without needing the key.
 */
export function isEncrypted(value: string): boolean {
  if (typeof value !== "string" || !value.startsWith(CREDENTIAL_PREFIX)) {
    return false;
  }

  const parts = value.slice(CREDENTIAL_PREFIX.length).split(":");
  if (parts.length !== 2) return false;

  try {
    const iv = base64ToBytes(parts[0]!);
    const payload = base64ToBytes(parts[1]!);
    return iv.length === IV_BYTES && payload.length >= GCM_TAG_BYTES;
  } catch {
    return false;
  }
}
