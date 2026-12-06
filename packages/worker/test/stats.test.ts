import { describe, expect, it } from "vitest";
import {
  logGamma,
  normalCdf,
  regularizedIncompleteBeta,
  regularizedIncompleteGamma,
  regularizedIncompleteGammaQ,
} from "../src/stats/special";
import { chiSquare, poissonRateTest, welchTTest, zTestTwoProps } from "../src/stats/tests";
import { uplift } from "../src/stats/uplift";

/**
 * Reference values were cross-checked with Python (scipy/statsmodels) by the
 * plan controller. They pin the numerical core so a report can never silently
 * drift from the statistics the milestone promises.
 */
describe("special functions", () => {
  it("computes logGamma at known points", () => {
    expect(logGamma(1)).toBeCloseTo(0, 12);
    expect(logGamma(0.5)).toBeCloseTo(0.5723649429247001, 10);
    expect(logGamma(5)).toBeCloseTo(Math.log(24), 12);
  });

  it("computes the regularized incomplete beta at a closed-form point", () => {
    // I_x(2, 3) = sum_{j=2..4} C(4, j) x^j (1-x)^(4-j).
    expect(regularizedIncompleteBeta(2, 3, 0.4)).toBeCloseTo(0.5248, 12);
    expect(regularizedIncompleteBeta(2, 3, 0)).toBe(0);
    expect(regularizedIncompleteBeta(2, 3, 1)).toBe(1);
  });

  it("computes the regularized incomplete gamma at known points", () => {
    expect(regularizedIncompleteGamma(1, 1)).toBeCloseTo(1 - Math.exp(-1), 10);
    expect(regularizedIncompleteGammaQ(0.5, 1)).toBeCloseTo(0.15729920705028513, 10);
    expect(regularizedIncompleteGamma(1, 0)).toBe(0);
    expect(regularizedIncompleteGammaQ(1, 0)).toBe(1);
  });
});

describe("normalCdf", () => {
  it("matches the standard normal at the 95% critical value", () => {
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 4);
  });

  it("is symmetric around zero", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 12);
    expect(normalCdf(-1.96)).toBeCloseTo(1 - normalCdf(1.96), 12);
  });

  it("matches known quantiles", () => {
    expect(normalCdf(1)).toBeCloseTo(0.841345, 5);
    expect(normalCdf(-2.575829)).toBeCloseTo(0.005, 6);
    expect(normalCdf(2.575829)).toBeCloseTo(0.995, 6);
  });

  it("handles the infinite tails", () => {
    expect(normalCdf(Number.POSITIVE_INFINITY)).toBe(1);
    expect(normalCdf(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

describe("zTestTwoProps", () => {
  it("matches reference", () => {
    const r = zTestTwoProps(0.10, 1000, 0.12, 1000);
    expect(r.z).toBeCloseTo(1.4293, 3);
    expect(r.p).toBeCloseTo(0.1529, 3);
  });

  it("is two-sided and direction-agnostic", () => {
    const forward = zTestTwoProps(0.10, 1000, 0.12, 1000);
    const backward = zTestTwoProps(0.12, 1000, 0.10, 1000);
    expect(backward.z).toBeCloseTo(-forward.z, 12);
    expect(backward.p).toBeCloseTo(forward.p, 12);
  });

  it("returns p = 1 when the proportions are identical", () => {
    const r = zTestTwoProps(0.1, 500, 0.1, 500);
    expect(r.z).toBeCloseTo(0, 12);
    expect(r.p).toBeCloseTo(1, 12);
  });

  it("returns p = 1 for identical zero proportions (zero pooled variance)", () => {
    const r = zTestTwoProps(0, 1000, 0, 1000);
    expect(r.z).toBe(0);
    expect(r.p).toBe(1);
  });
});

describe("poissonRateTest", () => {
  it("compares rates above 1 with a hand-computed Poisson z", () => {
    // v1 = 2.0, v2 = 2.4 over 1,000 exposures each:
    // SE = sqrt(2/1000 + 2.4/1000) = 0.0663324958...
    // z = (2.0 - 2.4) / SE = -6.0302268...
    // two-sided p = 2·Φ(−|z|) = 1.6372965e-9.
    const r = poissonRateTest(2.0, 1000, 2.4, 1000);
    const standardError = Math.sqrt(2.0 / 1000 + 2.4 / 1000);
    const z = (2.0 - 2.4) / standardError;
    expect(r.z).toBeCloseTo(z, 12);
    expect(r.p).toBeCloseTo(1.6372965205846413e-9, 12);
  });

  it("is two-sided and direction-agnostic", () => {
    const forward = poissonRateTest(2.0, 1000, 2.4, 1000);
    const backward = poissonRateTest(2.4, 1000, 2.0, 1000);
    expect(backward.z).toBeCloseTo(-forward.z, 12);
    expect(backward.p).toBeCloseTo(forward.p, 12);
  });

  it("returns p = 1 for identical zero rates", () => {
    const r = poissonRateTest(0, 1000, 0, 1000);
    expect(r.z).toBe(0);
    expect(r.p).toBe(1);
  });
});

/** Build equal-variance, equal-n Welch inputs with SE = 1 for a target t/df. */
function welchFromCritical(tCritical: number, df: number) {
  const n = df / 2 + 1;
  const variance = n / 2;
  return welchTTest(tCritical, Math.sqrt(variance), n, 0, Math.sqrt(variance), n);
}

describe("welchTTest", () => {
  it("matches the t critical value at df = 10 (p ~ 0.05)", () => {
    const r = welchFromCritical(2.228, 10);
    expect(r.t).toBeCloseTo(2.228, 3);
    expect(r.df).toBeCloseTo(10, 10);
    expect(r.p).toBeGreaterThanOrEqual(0.049);
    expect(r.p).toBeLessThanOrEqual(0.051);
  });

  it("matches the t critical value at df = 10 (p ~ 0.10)", () => {
    const r = welchFromCritical(1.812, 10);
    expect(r.t).toBeCloseTo(1.812, 3);
    expect(r.df).toBeCloseTo(10, 10);
    expect(r.p).toBeGreaterThanOrEqual(0.099);
    expect(r.p).toBeLessThanOrEqual(0.101);
  });

  it("matches the t critical value at df = 20 (p ~ 0.05)", () => {
    const r = welchFromCritical(2.086, 20);
    expect(r.t).toBeCloseTo(2.086, 3);
    expect(r.df).toBeCloseTo(20, 10);
    expect(r.p).toBeGreaterThanOrEqual(0.049);
    expect(r.p).toBeLessThanOrEqual(0.051);
  });

  it("uses Welch-Satterthwaite df for unequal variances and samples", () => {
    const r = welchTTest(0.2, 0.5, 40, 0.1, 0.25, 90);
    const v1 = 0.5 ** 2 / 40;
    const v2 = 0.25 ** 2 / 90;
    const expectedDf = (v1 + v2) ** 2 / (v1 ** 2 / 39 + v2 ** 2 / 89);
    expect(r.df).toBeCloseTo(expectedDf, 10);
    expect(r.t).toBeCloseTo((0.2 - 0.1) / Math.sqrt(v1 + v2), 12);
  });

  it("is two-sided and direction-agnostic", () => {
    const forward = welchTTest(1, 2, 30, 0, 2, 40);
    const backward = welchTTest(0, 2, 40, 1, 2, 30);
    expect(backward.t).toBeCloseTo(-forward.t, 12);
    expect(backward.p).toBeCloseTo(forward.p, 12);
  });
});

/** Choose observed counts so that sum((o-e)^2/e) equals the target statistic. */
function chiSquareFor(statistic: number, df: number) {
  const observed = new Array<number>(df + 1).fill(1);
  const expected = new Array<number>(df + 1).fill(1);
  observed[0] = 1 + Math.sqrt(statistic);
  return chiSquare(observed, expected);
}

describe("chiSquare", () => {
  it("matches the chi-square critical values at p ~ 0.05", () => {
    const cases: Array<[statistic: number, df: number]> = [
      [3.841, 1],
      [7.815, 3],
      [11.070, 5],
    ];
    for (const [statistic, df] of cases) {
      const r = chiSquareFor(statistic, df);
      expect(r.chi2, `chi2 at df=${df}`).toBeCloseTo(statistic, 10);
      expect(r.df, `df at df=${df}`).toBe(df);
      expect(r.p, `p at df=${df}`).toBeGreaterThanOrEqual(0.049);
      expect(r.p, `p at df=${df}`).toBeLessThanOrEqual(0.051);
    }
  });

  it("uses array length minus one as df", () => {
    expect(chiSquare([10, 10], [10, 10]).df).toBe(1);
    expect(chiSquare([10, 10, 10, 10], [10, 10, 10, 10]).df).toBe(3);
  });

  it("returns p = 1 when observed equals expected", () => {
    const r = chiSquare([12, 8, 5], [12, 8, 5]);
    expect(r.chi2).toBe(0);
    expect(r.p).toBeCloseTo(1, 12);
  });
});

describe("uplift", () => {
  it("computes absolute and relative uplift", () => {
    const r = uplift(0.12, 0.1);
    expect(r.abs).toBeCloseTo(0.02, 10);
    expect(r.rel).toBeCloseTo(0.2, 10);
  });

  it("supports negative uplift", () => {
    const r = uplift(0.1, 0.12);
    expect(r.abs).toBeCloseTo(-0.02, 10);
    expect(r.rel).toBeCloseTo(-1 / 6, 10);
  });

  it("returns rel = null when control is zero", () => {
    const r = uplift(0.12, 0);
    expect(r.abs).toBeCloseTo(0.12, 10);
    expect(r.rel).toBeNull();
  });

  it("returns nulls when either side is missing", () => {
    expect(uplift(null, 0.1)).toEqual({ abs: null, rel: null });
    expect(uplift(0.1, null)).toEqual({ abs: null, rel: null });
    expect(uplift(null, null)).toEqual({ abs: null, rel: null });
  });
});
