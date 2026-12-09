export type CredentialErrorCode =
  | "key_missing"
  | "key_invalid"
  | "format_invalid"
  | "decryption_failed";

/** Base class for every credential failure. Callers can map `code` to HTTP
 *  status without depending on a product-specific error type. */
export class CredentialError extends Error {
  readonly code: CredentialErrorCode;

  constructor(code: CredentialErrorCode, message: string) {
    super(message);
    this.name = "CredentialError";
    this.code = code;
  }
}

export class CredentialKeyMissingError extends CredentialError {
  constructor() {
    super("key_missing", "CREDENTIAL_KEY is not configured");
    this.name = "CredentialKeyMissingError";
  }
}

export class CredentialKeyInvalidError extends CredentialError {
  constructor() {
    super(
      "key_invalid",
      "Invalid CREDENTIAL_KEY: expected 64-char hex or 44-char base64 encoding of 32 bytes",
    );
    this.name = "CredentialKeyInvalidError";
  }
}

export class CredentialFormatError extends CredentialError {
  constructor() {
    super("format_invalid", "Malformed credential: unsupported format");
    this.name = "CredentialFormatError";
  }
}

export class CredentialDecryptionError extends CredentialError {
  constructor() {
    super("decryption_failed", "Credential decryption failed");
    this.name = "CredentialDecryptionError";
  }
}
