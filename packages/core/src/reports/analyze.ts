import type { MetricDirection } from "../db/schema";
import { chiSquare } from "../stats/tests";

/**
 * Analysis layer: turn accumulated report numbers into the milestone's pinned
 * verdicts — SRM, guardrail breaches and the suggested conclusion. Everything
 * here is pure; the caller owns data loading.
 *
 * Degenerate inputs are filtered before they reach the stats core: with no
 * exposure observations we report `available: false` rather than a NaN test,
 * and only positive expected shares are ever handed to `chiSquare`.
 */

export interface SrmVariant {
  key: string;
  subStart: number;
  subEnd: number;
  isControl: boolean;
}

export interface SrmExpectedShare {
  variant_key: string;
  share: number;
}

export interface SrmObservedCount {
  variant_key: string;
  count: number;
}

export interface SrmResult {
  available: boolean;
  chi2: number | null;
  df: number;
  p: number | null;
  breached: boolean;
  expected: SrmExpectedShare[];
  observed: SrmObservedCount[];
}

/** Clamp a variant sub-interval to the experiment range; never negative. */
function inRangeLength(
  variant: SrmVariant,
  rangeStart: number,
  rangeEnd: number,
): number {
  return Math.max(
    0,
    Math.min(variant.subEnd, rangeEnd) - Math.max(variant.subStart, rangeStart),
  );
}

/**
 * Sample-ratio-mismatch check.
 *
 * Observed counts are exposure denominators per variant. Expected shares come
 * from the variant sub-intervals normalised over the experiment range:
 * `unallocated: "control"` folds the uncovered range into the control arm,
 * while `unallocated: "none"` drops it and normalises over the covered
 * variants only.
 *
 * Returns `available: false` (with null chi2/p) when the test cannot be
 * defined: fewer than two variants, an empty range, a variant with no expected
 * share, or no observed exposures at all. This keeps every degenerate case out
 * of `chiSquare` (which would otherwise divide by zero or test with df = 0).
 */
export function computeSrm(
  variants: SrmVariant[],
  rangeStart: number,
  rangeEnd: number,
  unallocated: "control" | "none",
  observed: Map<string, number>,
): SrmResult {
  const df = Math.max(0, variants.length - 1);
  const counts = variants.map((variant) => {
    const count = observed.get(variant.key) ?? 0;
    return Number.isFinite(count) && count > 0 ? count : 0;
  });
  const observedTotal = counts.reduce((sum, count) => sum + count, 0);

  // Share each variant owns before assigning the uncovered range.
  const lengths = variants.map((variant) =>
    inRangeLength(variant, rangeStart, rangeEnd),
  );
  const covered = lengths.reduce((sum, length) => sum + length, 0);

  // Expected mass per variant. With `control` the uncovered portion is added to
  // the control variant; with `none` it is discarded. If a malformed
  // experiment has no control arm, the uncovered range is discarded too.
  const effective = [...lengths];
  if (unallocated === "control") {
    const uncovered = Math.max(0, rangeEnd - rangeStart - covered);
    const controlIndex = variants.findIndex((variant) => variant.isControl);
    if (controlIndex >= 0) {
      effective[controlIndex] = effective[controlIndex]! + uncovered;
    }
  }

  const total = effective.reduce((sum, length) => sum + length, 0);
  const shares =
    total > 0 ? effective.map((length) => length / total) : effective.map(() => 0);

  const expected: SrmExpectedShare[] = variants.map((variant, index) => ({
    variant_key: variant.key,
    share: shares[index]!,
  }));
  const observedCounts: SrmObservedCount[] = variants.map((variant, index) => ({
    variant_key: variant.key,
    count: counts[index]!,
  }));

  const testable =
    variants.length >= 2 &&
    rangeEnd > rangeStart &&
    total > 0 &&
    // A zero expected share would make the chi-square term undefined.
    effective.every((length) => length > 0) &&
    observedTotal > 0;

  if (!testable) {
    return {
      available: false,
      chi2: null,
      df,
      p: null,
      breached: false,
      expected,
      observed: observedCounts,
    };
  }

  const expectedCounts = shares.map((share) => share * observedTotal);
  const result = chiSquare(counts, expectedCounts);

  // Defensive: the guards above should make this unreachable, but never leak a
  // NaN p-value into a report.
  if (!Number.isFinite(result.chi2) || !Number.isFinite(result.p)) {
    return {
      available: false,
      chi2: null,
      df,
      p: null,
      breached: false,
      expected,
      observed: observedCounts,
    };
  }

  return {
    available: true,
    chi2: result.chi2,
    df: result.df,
    p: result.p,
    breached: result.p < 0.05,
    expected,
    observed: observedCounts,
  };
}

export interface GuardrailMetric {
  direction: MetricDirection;
  isGuardrail: true;
}

export interface GuardrailArm {
  value: number | null;
  denominator: number;
}

/**
 * A guardrail is breached only when its comparison is significant (p < 0.05)
 * and the variant moved in the disallowed direction: higher_better dropped or
 * lower_better rose. Missing values and empty denominators are not testable.
 */
export function evaluateGuardrail(
  metric: GuardrailMetric,
  control: GuardrailArm,
  variant: GuardrailArm,
  p: number | null,
): boolean {
  if (!metric.isGuardrail) return false;
  if (p === null || !Number.isFinite(p) || p >= 0.05) return false;
  if (control.value === null || variant.value === null) return false;
  if (!(control.denominator > 0) || !(variant.denominator > 0)) return false;
  if (control.value === variant.value) return false;

  switch (metric.direction) {
    case "higher_better":
      return variant.value < control.value;
    case "lower_better":
      return variant.value > control.value;
    default:
      return false;
  }
}

export type ConclusionType = "investigate" | "rollback" | "rollout" | "extend";

export interface PrimaryVariantSignal {
  key: string;
  value: number | null;
  p: number | null;
  direction: string;
  upliftRel: number | null;
}

export interface ConclusionInput {
  srmBreached: boolean;
  guardrailBreaches: Array<{ name: string }>;
  primary: {
    controlValue: number | null;
    variants: PrimaryVariantSignal[];
  };
}

export interface Conclusion {
  type: ConclusionType;
  variant_key?: string;
  text: string;
}

function isSignificant(p: number | null): boolean {
  return p !== null && Number.isFinite(p) && p < 0.05;
}

function isBetter(
  direction: string,
  value: number,
  controlValue: number,
): boolean {
  switch (direction) {
    case "higher_better":
      return value > controlValue;
    case "lower_better":
      return value < controlValue;
    default:
      return false;
  }
}

function isWorse(
  direction: string,
  value: number,
  controlValue: number,
): boolean {
  switch (direction) {
    case "higher_better":
      return value < controlValue;
    case "lower_better":
      return value > controlValue;
    default:
      return false;
  }
}

/** Relative uplift (0.2) as a report percentage ("20%"). */
function formatUplift(rel: number): string {
  return `${Math.round(rel * 10_000) / 100}%`;
}

/**
 * Suggested conclusion, in pinned priority order:
 *   1. SRM breach    → investigate (data problem outranks every verdict)
 *   2. guardrail     → rollback
 *   3. significant win, no guardrail breach → rollout the best variant
 *   4. every non-control variant significantly worse → rollback
 *   5. otherwise     → extend
 */
export function suggestConclusion(input: ConclusionInput): Conclusion {
  if (input.srmBreached) {
    return {
      type: "investigate",
      text: "数据异常：分流比例与期望不符，建议排查分流与埋点",
    };
  }

  if (input.guardrailBreaches.length > 0) {
    const name = input.guardrailBreaches[0]!.name;
    return {
      type: "rollback",
      text: `护栏指标 ${name} 显著恶化，建议回滚`,
    };
  }

  const controlValue = input.primary.controlValue;
  const comparable =
    controlValue !== null && Number.isFinite(controlValue) ? controlValue : null;

  const betterVariants = input.primary.variants.filter((variant) => {
    if (comparable === null) return false;
    if (variant.value === null || !Number.isFinite(variant.value)) return false;
    if (!isSignificant(variant.p)) return false;
    return isBetter(variant.direction, variant.value, comparable);
  });

  if (betterVariants.length > 0) {
    // best = the significant winner with the largest relative uplift. Variants
    // whose uplift is undefined (control value zero) cannot be ranked, so they
    // only win when every candidate has a null uplift.
    let best = betterVariants[0]!;
    for (const candidate of betterVariants.slice(1)) {
      const bestRel = best.upliftRel;
      const candidateRel = candidate.upliftRel;
      if (candidateRel === null || !Number.isFinite(candidateRel)) continue;
      if (bestRel === null || !Number.isFinite(bestRel) || candidateRel > bestRel) {
        best = candidate;
      }
    }

    // Relative uplift is undefined when the control value is zero; omit the
    // parenthetical rather than rendering "uplift rel —".
    const rel = best.upliftRel;
    const relText =
      rel !== null && Number.isFinite(rel)
        ? `（uplift rel ${formatUplift(rel)}）`
        : "";
    return {
      type: "rollout",
      variant_key: best.key,
      text: `变体 ${best.key} 主指标显著优于对照${relText}，建议放量`,
    };
  }

  const allWorse =
    input.primary.variants.length > 0 &&
    comparable !== null &&
    input.primary.variants.every(
      (variant) =>
        variant.value !== null &&
        Number.isFinite(variant.value) &&
        isSignificant(variant.p) &&
        isWorse(variant.direction, variant.value, comparable),
    );

  if (allWorse) {
    return { type: "rollback", text: "主指标显著恶化，建议回滚" };
  }

  return { type: "extend", text: "证据不足，建议延长实验/继续观察" };
}
