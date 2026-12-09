import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/demo-password";

describe("demo password hasher", () => {
  it("uses the demo-only PBKDF2 format and verifies the password", async () => {
    const hasher = createDemoPasswordHasher();
    const hash = await hasher.hash("demo2026");

    expect(hash).toMatch(/^pbkdf2-sha256\$1000\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    await expect(hasher.verify(hash, "demo2026")).resolves.toBe(true);
    await expect(hasher.verify(hash, "wrong")).resolves.toBe(false);
  });

  it("uses a fresh salt and rejects malformed hashes without throwing", async () => {
    const hasher = createDemoPasswordHasher();
    const first = await hasher.hash("demo2026");
    const second = await hasher.hash("demo2026");

    expect(first).not.toBe(second);
    await expect(hasher.verify("not-a-hash", "demo2026")).resolves.toBe(false);
    await expect(
      hasher.verify("pbkdf2-sha256$1000$***$***", "demo2026"),
    ).resolves.toBe(false);
  });
});
