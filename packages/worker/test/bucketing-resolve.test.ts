/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import { findFreeRange, subRanges } from "../src/bucketing/allocate";
import {
  resolveBucket,
  type ResolvableExperiment,
  type ResolvableVariant,
} from "../src/bucketing/resolve";

const BUCKET_COUNT = 10_000;

function widths(ranges: Array<[number, number]>): number[] {
  return ranges.map(([start, end]) => end - start);
}

function experiment(
  overrides: Partial<ResolvableExperiment> & Pick<ResolvableExperiment, "id">,
): ResolvableExperiment {
  return {
    name: `Experiment ${overrides.id}`,
    status: "running",
    rangeStart: 0,
    rangeEnd: BUCKET_COUNT,
    unallocated: "control",
    configVersion: 1,
    ...overrides,
  };
}

function variant(
  key: string,
  subStart: number,
  subEnd: number,
  payload: unknown,
  isControl: boolean,
): ResolvableVariant {
  return { key, subStart, subEnd, payload, isControl };
}

describe("findFreeRange", () => {
  it("returns the lowest range when the layer is empty", () => {
    expect(findFreeRange([], 500)).toEqual([0, 500]);
  });

  it("returns the lowest gap after an occupied range", () => {
    expect(findFreeRange([[1000, 2000]], 300)).toEqual([0, 300]);
  });

  it("finds a gap between occupied ranges", () => {
    expect(findFreeRange([[0, 1000], [2000, 3000]], 1000)).toEqual([1000, 2000]);
  });

  it("skips gaps that are too small", () => {
    // Two 100-bucket gaps exist before 300; a 500-bucket request must fit after it.
    expect(findFreeRange([[0, 100], [200, 300]], 500)).toEqual([300, 800]);
  });

  it("merges unsorted and overlapping occupied ranges", () => {
    expect(findFreeRange([[2000, 3000], [0, 500], [400, 700]], 1300)).toEqual([700, 2000]);
  });

  it("returns null when the layer is full", () => {
    expect(findFreeRange([[0, BUCKET_COUNT]], 1)).toBeNull();
    expect(findFreeRange([[0, 4000], [4000, BUCKET_COUNT]], 1)).toBeNull();
  });

  it("returns null when the trailing gap is smaller than requested", () => {
    expect(findFreeRange([[0, 9500]], 600)).toBeNull();
  });

  it("can allocate the whole empty layer", () => {
    expect(findFreeRange([], BUCKET_COUNT)).toEqual([0, BUCKET_COUNT]);
    expect(findFreeRange([[0, 1]], BUCKET_COUNT)).toBeNull();
  });

  it("rejects a non-positive request size", () => {
    expect(findFreeRange([], 0)).toBeNull();
    expect(findFreeRange([], -1)).toBeNull();
  });
});

describe("subRanges", () => {
  it("lays out 0.5/0.3/0.2 contiguously across [0,1000)", () => {
    const ranges = subRanges([0, 1000], [0.5, 0.3, 0.2]);

    expect(ranges).toEqual([
      [0, 500],
      [500, 800],
      [800, 1000],
    ]);
    expect(widths(ranges)).toEqual([500, 300, 200]);
    expect(ranges.reduce((sum, [start, end]) => sum + (end - start), 0)).toBe(1000);
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i]![0]).toBe(ranges[i - 1]![1]);
    }
  });

  it("floors each share and gives the remainder to the last segment", () => {
    expect(subRanges([0, 10], [1 / 3, 1 / 3, 1 / 3])).toEqual([
      [0, 3],
      [3, 6],
      [6, 10],
    ]);
    expect(widths(subRanges([0, 10], [0.25, 0.25, 0.25, 0.25]))).toEqual([2, 2, 2, 4]);
  });

  it("keeps the experiment offset", () => {
    expect(subRanges([200, 1200], [0.25, 0.25, 0.5])).toEqual([
      [200, 450],
      [450, 700],
      [700, 1200],
    ]);
  });

  it("handles a single share by covering the whole experiment range", () => {
    expect(subRanges([100, 600], [1])).toEqual([[100, 600]]);
  });

  it("returns an empty layout when there are no shares", () => {
    expect(subRanges([0, 1000], [])).toEqual([]);
  });
});

describe("resolveBucket", () => {
  const expA = experiment({
    id: "exp-a",
    name: "Experiment A",
    rangeStart: 0,
    rangeEnd: 3000,
    configVersion: 3,
  });

  const variantsByExperiment = new Map<string, ResolvableVariant[]>([
    [
      "exp-a",
      [
        variant("control", 0, 1500, { color: "light" }, true),
        variant("treatment", 1500, 3000, { color: "blue" }, false),
      ],
    ],
  ]);

  it("resolves a running experiment to the variant covering the bucket", () => {
    expect(resolveBucket(2000, [expA], variantsByExperiment)).toEqual({
      bucket: 2000,
      experiment: { id: "exp-a", name: "Experiment A", configVersion: 3 },
      variant: { key: "treatment", payload: { color: "blue" }, isControl: false },
    });
  });

  it("treats subStart as inclusive and subEnd as exclusive", () => {
    expect(resolveBucket(0, [expA], variantsByExperiment).variant?.key).toBe("control");
    expect(resolveBucket(1499, [expA], variantsByExperiment).variant?.key).toBe("control");
    expect(resolveBucket(1500, [expA], variantsByExperiment).variant?.key).toBe("treatment");
    expect(resolveBucket(2999, [expA], variantsByExperiment).variant?.key).toBe("treatment");
  });

  it("treats rangeStart as inclusive and rangeEnd as exclusive", () => {
    expect(resolveBucket(0, [expA], variantsByExperiment).experiment?.id).toBe("exp-a");
    expect(resolveBucket(2999, [expA], variantsByExperiment).experiment?.id).toBe("exp-a");
    expect(resolveBucket(3000, [expA], variantsByExperiment)).toEqual({
      bucket: 3000,
      experiment: null,
      variant: null,
    });
  });

  it("ignores every non-running status even inside the experiment range", () => {
    const statuses = ["draft", "paused", "concluded", "archived"];
    const inactive = statuses.map((status, index) =>
      experiment({
        id: `exp-${status}`,
        status,
        rangeStart: 3000 + index * 1000,
        rangeEnd: 3500 + index * 1000,
      }),
    );

    for (const candidate of inactive) {
      expect(resolveBucket(3250, [candidate], variantsByExperiment)).toEqual({
        bucket: 3250,
        experiment: null,
        variant: null,
      });
    }
    expect(resolveBucket(3250, [expA, ...inactive], variantsByExperiment).experiment).toBeNull();
  });

  it("returns a null experiment when no experiment covers the bucket", () => {
    expect(resolveBucket(9500, [expA], variantsByExperiment)).toEqual({
      bucket: 9500,
      experiment: null,
      variant: null,
    });
  });

  it("assigns uncovered buckets to the control variant when unallocated=control", () => {
    const expControlGap = experiment({
      id: "exp-control-gap",
      rangeStart: 7000,
      rangeEnd: 9000,
      unallocated: "control",
      configVersion: 7,
    });
    const variants = new Map<string, ResolvableVariant[]>([
      [
        "exp-control-gap",
        [
          variant("control", 7000, 8000, { color: "light" }, true),
          variant("treatment", 8000, 8500, { color: "blue" }, false),
        ],
      ],
    ]);

    expect(resolveBucket(8700, [expControlGap], variants)).toEqual({
      bucket: 8700,
      experiment: { id: "exp-control-gap", name: "Experiment exp-control-gap", configVersion: 7 },
      variant: { key: "control", payload: { color: "light" }, isControl: true },
    });
  });

  it("returns a null variant for uncovered buckets when unallocated=none", () => {
    const expNone = experiment({
      id: "exp-none",
      rangeStart: 6000,
      rangeEnd: 7000,
      unallocated: "none",
    });
    const variants = new Map<string, ResolvableVariant[]>([
      [
        "exp-none",
        [
          variant("control", 6000, 6500, { color: "light" }, true),
          variant("treatment", 6500, 6750, { color: "blue" }, false),
        ],
      ],
    ]);

    expect(resolveBucket(6800, [expNone], variants)).toEqual({
      bucket: 6800,
      experiment: { id: "exp-none", name: "Experiment exp-none", configVersion: 1 },
      variant: null,
    });
  });

  it("matches only the first experiment when given structurally invalid overlaps", () => {
    // The allocator keeps experiment ranges disjoint, so this cannot happen in
    // production. If corrupt data does overlap, resolution stays deterministic:
    // the first matching running experiment wins, so one bucket is never
    // assigned twice.
    const overlapping = experiment({
      id: "exp-overlap",
      rangeStart: 0,
      rangeEnd: 3000,
    });
    const overlappingVariants = new Map<string, ResolvableVariant[]>([
      ["exp-overlap", [variant("other", 0, 3000, { color: "red" }, false)]],
    ]);

    expect(resolveBucket(1000, [expA, overlapping], new Map([
      ...variantsByExperiment,
      ...overlappingVariants,
    ])).experiment?.id).toBe("exp-a");
    expect(resolveBucket(1000, [overlapping, expA], new Map([
      ...overlappingVariants,
      ...variantsByExperiment,
    ])).experiment?.id).toBe("exp-overlap");
  });

  it("does not mutate the inputs", () => {
    const experiments = [expA];
    const variants = variantsByExperiment.get("exp-a")!;
    const variantsSnapshot = variants.map((item) => ({ ...item }));
    const experimentsSnapshot = experiments.map((item) => ({ ...item }));

    resolveBucket(2000, experiments, variantsByExperiment);

    expect(experiments).toEqual(experimentsSnapshot);
    expect(variants).toEqual(variantsSnapshot);
  });
});
