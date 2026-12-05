/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import {
  generateToken,
  hashApiToken,
  hashPassword,
  verifyPassword,
} from "../src/auth/crypto";

describe("crypto", () => {
  it("hashPassword/verifyPassword roundtrip", async () => {
    const h = await hashPassword("pw123456");
    expect(await verifyPassword(h, "pw123456")).toBe(true);
    expect(await verifyPassword(h, "wrong")).toBe(false);
  });
  it("generateToken returns 64 hex chars", () => {
    expect(generateToken()).toMatch(/^[0-9a-f]{64}$/);
  });
  it("hashApiToken is sha-256 hex and deterministic", async () => {
    const t = "tl_" + generateToken();
    expect(await hashApiToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashApiToken(t)).toBe(await hashApiToken(t));
  });
});
