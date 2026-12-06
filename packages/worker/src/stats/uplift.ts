/**
 * Absolute and relative uplift of a variant over control.
 * Returns nulls when either side is missing; relative uplift is undefined
 * when the control value is zero.
 */
export function uplift(
  variantValue: number | null,
  controlValue: number | null,
): { abs: number | null; rel: number | null } {
  if (variantValue === null || controlValue === null) {
    return { abs: null, rel: null };
  }

  const abs = variantValue - controlValue;
  const rel = controlValue === 0 ? null : abs / controlValue;
  return { abs, rel };
}
