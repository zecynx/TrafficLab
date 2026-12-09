import { describe, expect, it } from "vitest";
import {
  CredentialDecryptionError,
  CredentialKeyInvalidError,
  CredentialKeyMissingError,
  decryptCredential,
  encryptCredential,
  importCredentialKey,
  loadCredentialKey,
} from "../src/security";

const HEX_KEY = "11".repeat(32);
const OTHER_HEX_KEY = "22".repeat(32);

describe("credential encryption", () => {
  it("round-trips plaintext with a fixed key", async () => {
    const plaintext = "qj_live_abc123";
    const stored = await encryptCredential(HEX_KEY, plaintext);
    expect(stored).not.toContain(plaintext);
    expect(await decryptCredential(HEX_KEY, stored)).toBe(plaintext);
  });

  it("uses the enc:v1 envelope", async () => {
    const stored = await encryptCredential(HEX_KEY, "token");
    expect(stored.startsWith("enc:v1:")).toBe(true);
  });

  it("throws CredentialDecryptionError with the wrong key", async () => {
    const stored = await encryptCredential(HEX_KEY, "token");
    await expect(decryptCredential(OTHER_HEX_KEY, stored)).rejects.toBeInstanceOf(
      CredentialDecryptionError,
    );
  });

  it("throws CredentialKeyMissingError when key material is missing", async () => {
    await expect(importCredentialKey(undefined)).rejects.toBeInstanceOf(
      CredentialKeyMissingError,
    );
  });

  it("loadCredentialKey returns null when CREDENTIAL_KEY is unset", async () => {
    await expect(loadCredentialKey({})).resolves.toBeNull();
  });

  it("rejects malformed key material", async () => {
    await expect(importCredentialKey("not-a-key")).rejects.toBeInstanceOf(
      CredentialKeyInvalidError,
    );
  });
});
