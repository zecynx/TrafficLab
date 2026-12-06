import {
  normalCdf,
  regularizedIncompleteBeta,
  regularizedIncompleteGammaQ,
} from "./special";

/**
 * Two-proportion z test, pooled standard error, two-sided p-value.
 * Inputs are proportions in [0, 1] and sample sizes per arm.
 */
export function zTestTwoProps(
  p1: number,
  n1: number,
  p2: number,
  n2: number,
): { z: number; p: number } {
  const pooled = (p1 * n1 + p2 * n2) / (n1 + n2);
  const standardError = Math.sqrt(
    pooled * (1 - pooled) * (1 / n1 + 1 / n2),
  );
  // Zero pooled variance can only happen when both arms sit at the same
  // boundary (0% or 100%), i.e. there is no observable difference.
  if (standardError === 0) return { z: 0, p: 1 };
  const z = (p2 - p1) / standardError;
  // Evaluate the lower tail directly so p-values stay precise far from zero.
  const p = 2 * normalCdf(-Math.abs(z));
  return { z, p };
}

/**
 * Two-sided Poisson rate comparison for count metrics (`count / exposure`).
 *
 * Unlike a proportion, a count rate is not bounded by 1 ("人均次数"), so the
 * pooled proportion z test degenerates there. A count rate's variance is
 * `v / n` (Poisson), giving `SE = sqrt(v1/n1 + v2/n2)`. Identical zero rates
 * have no observed difference, so they report p = 1 rather than NaN.
 */
export function poissonRateTest(
  v1: number,
  n1: number,
  v2: number,
  n2: number,
): { z: number; p: number } {
  const standardError = Math.sqrt(v1 / n1 + v2 / n2);
  if (standardError === 0) return { z: 0, p: 1 };
  const z = (v1 - v2) / standardError;
  const p = 2 * normalCdf(-Math.abs(z));
  return { z, p };
}

/**
 * Two-sided p-value for a t statistic with `df` degrees of freedom:
 * P(|T| >= |t|) = I_{df/(df + t^2)}(df/2, 1/2).
 */
export function tTestTwoSidedP(t: number, df: number): number {
  const x = df / (df + t * t);
  return regularizedIncompleteBeta(df / 2, 0.5, x);
}

/**
 * Welch's t test for two means with unequal variances, two-sided.
 * Standard deviations are passed as `s1` and `s2`.
 */
export function welchTTest(
  m1: number,
  s1: number,
  n1: number,
  m2: number,
  s2: number,
  n2: number,
): { t: number; df: number; p: number } {
  const v1 = (s1 * s1) / n1;
  const v2 = (s2 * s2) / n2;
  const standardError = Math.sqrt(v1 + v2);
  const t = (m1 - m2) / standardError;
  // Welch-Satterthwaite degrees of freedom.
  const df =
    (v1 + v2) ** 2 / (v1 ** 2 / (n1 - 1) + v2 ** 2 / (n2 - 1));
  const p = tTestTwoSidedP(t, df);
  return { t, df, p };
}

/**
 * Pearson chi-square goodness-of-fit / independence statistic.
 * Degrees of freedom are `observed.length - 1`; the p-value is the upper
 * tail of the chi-square distribution.
 */
export function chiSquare(
  observed: number[],
  expected: number[],
): { chi2: number; df: number; p: number } {
  let chi2 = 0;
  for (let i = 0; i < observed.length; i += 1) {
    const difference = observed[i]! - expected[i]!;
    chi2 += (difference * difference) / expected[i]!;
  }
  const df = observed.length - 1;
  const p = regularizedIncompleteGammaQ(df / 2, chi2 / 2);
  return { chi2, df, p };
}
