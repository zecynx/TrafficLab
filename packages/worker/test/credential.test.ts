/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client";
import { linkConfigs, tenants } from "../src/db/schema";
import {
  CredentialKeyMissingError,
  decryptCredential,
  encryptCredential,
  isEncrypted,
} from "../src/crypto/credential";

const HEX_KEY = "11".repeat(32);
const OTHER_HEX_KEY = "22".repeat(32);
// 32 bytes of 0x07, base64-encoded (44 chars).
const BASE64_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

describe("credential encryption", () => {
  it("round-trips plaintext with a hex key", async () => {
    const token = "qj_live_abc123";
    const stored = await encryptCredential(HEX_KEY, token);
    expect(stored).not.toContain(token);
    expect(await decryptCredential(HEX_KEY, stored)).toBe(token);
  });

  it("accepts a base64-encoded 32-byte key", async () => {
    const token = "sb_token_xyz";
    const stored = await encryptCredential(BASE64_KEY, token);
    expect(await decryptCredential(BASE64_KEY, stored)).toBe(token);
  });

  it("uses the enc:v1:<iv>:<ct+tag> format with a 96-bit iv", async () => {
    const stored = await encryptCredential(HEX_KEY, "token");
    expect(stored).toMatch(/^enc:v1:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}$/);
    const iv = stored.split(":")[2]!;
    expect(atob(iv)).toHaveLength(12);
  });

  it("produces a different ciphertext for the same plaintext (random iv)", async () => {
    const first = await encryptCredential(HEX_KEY, "same-token");
    const second = await encryptCredential(HEX_KEY, "same-token");
    expect(first).not.toBe(second);
    expect(await decryptCredential(HEX_KEY, first)).toBe("same-token");
    expect(await decryptCredential(HEX_KEY, second)).toBe("same-token");
  });

  it("fails authentication with the wrong key without leaking the plaintext", async () => {
    const token = "super-secret-token";
    const stored = await encryptCredential(HEX_KEY, token);
    await expect(decryptCredential(OTHER_HEX_KEY, stored)).rejects.toThrow();
    await expect(decryptCredential(OTHER_HEX_KEY, stored)).rejects.not.toThrow(token);
  });

  it("rejects tampered ciphertext", async () => {
    const stored = await encryptCredential(HEX_KEY, "token");
    const parts = stored.split(":");
    const ciphertext = atob(parts[3]!);
    const tampered = btoa(
      String.fromCharCode(ciphertext.charCodeAt(0) ^ 0xff) + ciphertext.slice(1),
    );
    const forged = `${parts[0]}:${parts[1]}:${parts[2]}:${tampered}`;
    await expect(decryptCredential(HEX_KEY, forged)).rejects.toThrow();
  });

  it("isEncrypted recognises its own output only", async () => {
    const stored = await encryptCredential(HEX_KEY, "token");
    expect(isEncrypted(stored)).toBe(true);
    expect(isEncrypted("plain-token")).toBe(false);
    expect(isEncrypted("")).toBe(false);
    expect(isEncrypted("enc:v1:not-base64:not-base64")).toBe(false);
    expect(isEncrypted("enc:v1:AAAA:AAAA")).toBe(false);
    // A payload shorter than the GCM tag cannot be a valid envelope.
    const [prefix, version, iv] = stored.split(":");
    expect(isEncrypted(`${prefix}:${version}:${iv}:AAAA`)).toBe(false);
  });

  it("fails closed when CREDENTIAL_KEY is not configured", async () => {
    await expect(encryptCredential("", "token")).rejects.toBeInstanceOf(
      CredentialKeyMissingError,
    );
    await expect(decryptCredential("", "enc:v1:AAAA:AAAA")).rejects.toBeInstanceOf(
      CredentialKeyMissingError,
    );
  });

  it("rejects malformed key material without echoing it", async () => {
    try {
      await encryptCredential("not-a-key", "token");
      expect.unreachable("encrypt should have thrown");
    } catch (error) {
      expect((error as Error).message).toMatch(/CREDENTIAL_KEY/);
      expect((error as Error).message).not.toContain("not-a-key");
    }
  });
});

describe("linkConfigs schema", () => {
  it("round-trips a fully populated row and allows a null token", async () => {
    const db = createDb(env as unknown as import("../src/env").Env);
    const tenantId = crypto.randomUUID();
    await db.insert(tenants).values({ id: tenantId, name: "Links" });

    const withTokenId = crypto.randomUUID();
    const tokenCiphertext = await encryptCredential(HEX_KEY, "qj-token");
    await db.insert(linkConfigs).values({
      id: withTokenId,
      tenantId,
      type: "queryjudge",
      name: "QueryJudge prod",
      endpoint: "https://qj.example.com",
      tokenCiphertext,
    });

    const withoutTokenId = crypto.randomUUID();
    await db.insert(linkConfigs).values({
      id: withoutTokenId,
      tenantId,
      type: "caseloop",
      name: "CaseLoop",
      endpoint: "https://case.example.com",
      tokenCiphertext: null,
    });

    const [withToken] = await db
      .select()
      .from(linkConfigs)
      .where(eq(linkConfigs.id, withTokenId));
    expect(withToken).toMatchObject({
      id: withTokenId,
      tenantId,
      type: "queryjudge",
      name: "QueryJudge prod",
      endpoint: "https://qj.example.com",
      tokenCiphertext,
    });
    expect(withToken?.createdAt).toBeInstanceOf(Date);
    expect(await decryptCredential(HEX_KEY, withToken!.tokenCiphertext!)).toBe(
      "qj-token",
    );

    const [withoutToken] = await db
      .select()
      .from(linkConfigs)
      .where(eq(linkConfigs.id, withoutTokenId));
    expect(withoutToken?.tokenCiphertext).toBeNull();

    // No unique constraint: two links may share the same tenant/type/name.
    await expect(
      db.insert(linkConfigs).values({
        id: crypto.randomUUID(),
        tenantId,
        type: "caseloop",
        name: "CaseLoop",
        endpoint: "https://case.example.com",
      }),
    ).resolves.toBeDefined();
  });
});
