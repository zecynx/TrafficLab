/**
 * Special functions for the statistics core.
 *
 * Workers-safe and dependency-free. The algorithms are the classic
 * Numerical Recipes formulations: Lentz continued fractions for the
 * incomplete beta and the upper incomplete gamma, and a series expansion for
 * the lower incomplete gamma. Precision target is ~1e-10 relative (fraction
 * convergence stops when the correction is below EPSILON), bounded by
 * MAX_ITERATIONS steps.
 */

const EPSILON = 1e-10;
const MAX_ITERATIONS = 200;
/** Smallest representable-ish denominator; avoids division by zero in Lentz. */
const FPMIN = 1e-300;
const LANCZOS_COEFFICIENTS = [
  76.18009172947146, -86.50532032941677, 24.01409824083091,
  -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5,
];

/** Natural log of the gamma function for x > 0 (Lanczos, Numerical Recipes). */
export function logGamma(x: number): number {
  let y = x;
  const tmp = x + 5.5;
  let series = 1.000000000190015;
  for (const coefficient of LANCZOS_COEFFICIENTS) {
    y += 1;
    series += coefficient / y;
  }
  return (
    -tmp +
    Math.log((2.5066282746310005 * series) / x) +
    (x + 0.5) * Math.log(tmp)
  );
}

/** Continued fraction for the incomplete beta function (Numerical Recipes). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;

  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;

  for (let m = 1; m <= MAX_ITERATIONS; m += 1) {
    const m2 = 2 * m;

    // Even step.
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;

    // Odd step.
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const delta = d * c;
    h *= delta;

    if (Math.abs(delta - 1) < EPSILON) break;
  }

  return h;
}

/**
 * Regularized incomplete beta function I_x(a, b), the CDF of the beta
 * distribution, for a > 0, b > 0.
 */
export function regularizedIncompleteBeta(
  a: number,
  b: number,
  x: number,
): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;

  const logBeta =
    logGamma(a + b) -
    logGamma(a) -
    logGamma(b) +
    a * Math.log(x) +
    b * Math.log1p(-x);
  const front = Math.exp(logBeta);

  // Use the continued fraction directly when it converges fast, otherwise
  // evaluate the mirror image to keep the fraction in its stable region.
  if (x < (a + 1) / (a + b + 2)) {
    return (front * betaContinuedFraction(a, b, x)) / a;
  }
  return 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b;
}

/** Series expansion for P(a, x); accurate when x < a + 1. */
function gammaSeries(a: number, x: number): number {
  let ap = a;
  let sum = 1 / a;
  let delta = sum;

  for (let n = 1; n <= MAX_ITERATIONS; n += 1) {
    ap += 1;
    delta *= x / ap;
    sum += delta;
    if (Math.abs(delta) < Math.abs(sum) * EPSILON) break;
  }

  return sum * Math.exp(-x + a * Math.log(x) - logGamma(a));
}

/** Continued fraction for Q(a, x); accurate when x >= a + 1 (Numerical Recipes). */
function gammaContinuedFraction(a: number, x: number): number {
  let b = x + 1 - a;
  let c = 1 / FPMIN;
  let d = 1 / b;
  let h = d;

  for (let i = 1; i <= MAX_ITERATIONS; i += 1) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = b + an / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < EPSILON) break;
  }

  return Math.exp(-x + a * Math.log(x) - logGamma(a)) * h;
}

/**
 * Regularized lower incomplete gamma function P(a, x) for a > 0, x >= 0.
 */
export function regularizedIncompleteGamma(a: number, x: number): number {
  if (x <= 0) return 0;
  if (x < a + 1) return gammaSeries(a, x);
  return 1 - gammaContinuedFraction(a, x);
}

/**
 * Regularized upper incomplete gamma function Q(a, x) = 1 - P(a, x).
 * Computed directly on the continued-fraction branch so tail probabilities
 * keep their precision.
 */
export function regularizedIncompleteGammaQ(a: number, x: number): number {
  if (x <= 0) return 1;
  if (x < a + 1) return 1 - gammaSeries(a, x);
  return gammaContinuedFraction(a, x);
}

/** Standard normal CDF, Phi(z). */
export function normalCdf(z: number): number {
  if (z === 0) return 0.5;
  if (z === Number.POSITIVE_INFINITY) return 1;
  if (z === Number.NEGATIVE_INFINITY) return 0;
  // Phi(z) = erfc(-z / sqrt(2)) / 2 and erfc(x) = Q(1/2, x^2).
  const x = Math.abs(z) / Math.SQRT2;
  const tail = regularizedIncompleteGammaQ(0.5, x * x) / 2;
  return z > 0 ? 1 - tail : tail;
}
