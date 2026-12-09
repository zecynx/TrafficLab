import { describe, expect, it } from "vitest";
import { compareMetric, meanVariance } from "../src/reports/metrics";

const rate = (numerator: number, denominator: number) => ({
  numerator,
  denominator,
  sumSquares: 0,
  legacyRows: 0,
  value: numerator / denominator,
});

describe("compareMetric", () => {
  it("returns the same two-sided rate p-value and a 95% CI", () => {
    const result = compareMetric("rate", rate(200, 1000), rate(250, 1000));
    expect(result.pValue).toBeCloseTo(0.00742, 3);
    expect(result.ciLow).toBeCloseTo(0.01346, 3);
    expect(result.ciHigh).toBeCloseTo(0.08654, 3);
    expect(result.testable).toBe(true);
  });

  it("returns no CI for degenerate or legacy samples", () => {
    expect(compareMetric("rate", rate(0, 0), rate(1, 10)).ciLow).toBeNull();
    expect(
      compareMetric("mean", { ...rate(10, 10), sumSquares: 0, legacyRows: 1 }, rate(10, 10)).ciLow,
    ).toBeNull();
  });

  it("returns no zero-width CI for a zero-event count comparison", () => {
    const zeroEvents = { ...rate(0, 100), value: 0 };
    const result = compareMetric("count", zeroEvents, zeroEvents);
    // Identical zero rates are still p = 1, but a zero unpooled SE cannot
    // support a confidence interval.
    expect(result.pValue).toBe(1);
    expect(result.ciLow).toBeNull();
    expect(result.ciHigh).toBeNull();
    expect(result.standardError).toBeNull();
  });

  it("computes the unbiased sample variance for mean metrics", () => {
    // Sample [3, 4, 5]: sum = 12, sum of squares = 50, mean = 4, s² = 1.
    expect(
      meanVariance({ numerator: 12, denominator: 3, sumSquares: 50, legacyRows: 0, value: 4 }),
    ).toBeCloseTo(1, 10);
  });
});
