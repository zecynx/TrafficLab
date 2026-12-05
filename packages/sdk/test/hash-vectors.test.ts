import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bucketFor } from "../src/hash.js";

interface BucketingVector {
  unitId: string;
  layerId: string;
  salt: string;
  bucket: number;
}

const vectorsPath = fileURLToPath(
  new URL("../../../bucketing-vectors/v1.json", import.meta.url),
);
const vectors = JSON.parse(
  readFileSync(vectorsPath, "utf8"),
) as BucketingVector[];

describe("published bucketing vectors v1", () => {
  it("loads exactly 100 frozen vectors", () => {
    expect(vectors).toHaveLength(100);
  });

  it("matches every published vector", async () => {
    for (const [index, vector] of vectors.entries()) {
      const actual = await bucketFor(
        vector.unitId,
        vector.layerId,
        vector.salt,
      );
      expect(
        actual,
        `vector #${index} ${JSON.stringify(vector)}`,
      ).toBe(vector.bucket);
    }
  });

  it("matches the three documented hand-calculated examples", async () => {
    await expect(bucketFor("user-42", "ui", "9f2c1a7b3d4e5f60")).resolves.toBe(
      5014,
    );
    await expect(
      bucketFor("用户-张三", "召回", "deadbeefcafebabe"),
    ).resolves.toBe(7734);
    await expect(
      bucketFor("tenant:user:42", "ranking", "0a1b2c3d4e5f6071"),
    ).resolves.toBe(7869);
  });

  it("is deterministic and accepts an empty unit id", async () => {
    const first = await bucketFor("", "ui", "9f2c1a7b3d4e5f60");
    const second = await bucketFor("", "ui", "9f2c1a7b3d4e5f60");
    expect(first).toBe(second);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(10_000);
  });
});
