import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bucketFor } from "../src/bucketing/hash";
import { findFreeRange, subRanges } from "../src/bucketing/allocate";
import { resolveBucket } from "../src/bucketing/resolve";

interface BucketingVector {
  unitId: string;
  layerId: string;
  salt: string;
  bucket: number;
}

// Published cross-language vectors live at the repository root so core, the
// worker, and third-party splitters all verify against the same artifact.
const vectors = JSON.parse(
  readFileSync(new URL("../../../bucketing-vectors/v1.json", import.meta.url), "utf8"),
) as BucketingVector[];

describe("bucketFor", () => {
  it("matches all published vectors", async () => {
    expect(vectors).toHaveLength(100);
    for (const vector of vectors) {
      const bucket = await bucketFor(vector.unitId, vector.layerId, vector.salt);
      expect(bucket, JSON.stringify(vector)).toBe(vector.bucket);
    }
  });

  it("keeps the documented examples in sync", async () => {
    expect(await bucketFor("user-42", "ui", "9f2c1a7b3d4e5f60")).toBe(5014);
    expect(await bucketFor("用户-张三", "召回", "deadbeefcafebabe")).toBe(7734);
    expect(await bucketFor("tenant:user:42", "ranking", "0a1b2c3d4e5f6071")).toBe(7869);
  });
});

describe("bucket allocation", () => {
  it("findFreeRange returns the lowest fitting gap", () => {
    expect(findFreeRange([[100, 200]], 50)).toEqual([0, 50]);
    expect(findFreeRange([[0, 1000]], 500)).toEqual([1000, 1500]);
    expect(findFreeRange([[0, 500], [1000, 1500]], 500)).toEqual([500, 1000]);
  });

  it("subRanges tiles the total without gaps or overlaps", () => {
    expect(subRanges([0, 100], [0.5, 0.5])).toEqual([[0, 50], [50, 100]]);
    expect(subRanges([0, 100], [0.3, 0.3, 0.4])).toEqual([
      [0, 30],
      [30, 60],
      [60, 100],
    ]);
  });
});

describe("resolveBucket", () => {
  it("resolves a bucket to its experiment and variant", () => {
    const assignment = resolveBucket(
      10,
      [
        {
          id: "exp",
          name: "Experiment",
          status: "running",
          rangeStart: 0,
          rangeEnd: 100,
          unallocated: "control",
          configVersion: 1,
        },
      ],
      new Map([
        [
          "exp",
          [
            { key: "control", subStart: 0, subEnd: 50, payload: { a: 1 }, isControl: true },
            { key: "treatment", subStart: 50, subEnd: 100, payload: { a: 2 }, isControl: false },
          ],
        ],
      ]),
    );

    expect(assignment.bucket).toBe(10);
    expect(assignment.experiment).toEqual({ id: "exp", name: "Experiment", configVersion: 1 });
    expect(assignment.variant).toEqual({ key: "control", payload: { a: 1 }, isControl: true });
  });
});
