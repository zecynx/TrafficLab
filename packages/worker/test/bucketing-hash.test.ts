/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import vectorsJson from "../../../bucketing-vectors/v1.json";
import { bucketFor } from "../src/bucketing/hash";

/**
 * Published cross-language test vectors live at the repository root so the
 * worker, the SDK, and third-party splitters verify against the same file.
 * The Workers test sandbox has a read-only virtual filesystem, so the JSON is
 * bundled at build time instead of read at runtime.
 */
interface BucketingVector {
  unitId: string;
  layerId: string;
  salt: string;
  bucket: number;
}

const vectors = vectorsJson as BucketingVector[];

const SALT_UI = "9f2c1a7b3d4e5f60";

describe("bucketFor", () => {
  it("matches published vectors", async () => {
    expect(vectors).toHaveLength(100);
    for (const vector of vectors) {
      const bucket = await bucketFor(vector.unitId, vector.layerId, vector.salt);
      expect(bucket, JSON.stringify(vector)).toBe(vector.bucket);
    }
  });

  it("covers ASCII, Chinese, emoji, empty string, and colon-bearing unitIds", () => {
    const unitIds = vectors.map((vector) => vector.unitId);

    expect(unitIds).toContain("");
    expect(unitIds.some((unitId) => /^[\x00-\x7f]+$/.test(unitId))).toBe(true);
    expect(unitIds.some((unitId) => /\p{Script=Han}/u.test(unitId))).toBe(true);
    expect(unitIds.some((unitId) => /\p{Extended_Pictographic}/u.test(unitId))).toBe(true);
    expect(unitIds.some((unitId) => unitId.includes(":"))).toBe(true);
  });

  it("spreads 10000 unitIds evenly across the bucket space", async () => {
    const counts = new Array<number>(10).fill(0);
    for (let i = 0; i < 10_000; i++) {
      const bucket = await bucketFor(`unit-${i}`, "ui", SALT_UI);
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(10_000);
      counts[Math.floor(bucket / 1_000)]! += 1;
    }

    const expected = 1_000;
    const spread = (Math.max(...counts) - Math.min(...counts)) / expected;
    // Coarse distribution check: 10 deciles must each land within 15% of 1000.
    expect(spread).toBeLessThan(0.15);
  }, 60_000);

  it("hashes the empty unitId without throwing", async () => {
    const bucket = await bucketFor("", "ui", SALT_UI);
    expect(Number.isInteger(bucket)).toBe(true);
    expect(bucket).toBeGreaterThanOrEqual(0);
    expect(bucket).toBeLessThan(10_000);
  });

  it("is deterministic for identical inputs", async () => {
    const first = await bucketFor("user-42", "ui", SALT_UI);
    const second = await bucketFor("user-42", "ui", SALT_UI);
    const third = await bucketFor("user-42", "ui", SALT_UI);
    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  it("keeps the documented examples in sync", async () => {
    // These literals are also printed in docs/bucketing-spec.md. They guard
    // against silently regenerating vectors after an accidental hash change.
    expect(await bucketFor("user-42", "ui", SALT_UI)).toBe(5014);
    expect(await bucketFor("用户-张三", "召回", "deadbeefcafebabe")).toBe(7734);
    expect(await bucketFor("tenant:user:42", "ranking", "0a1b2c3d4e5f6071")).toBe(7869);
  });
});
