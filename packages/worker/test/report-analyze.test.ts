import { describe, expect, it } from "vitest";
import {
  computeSrm,
  evaluateGuardrail,
  suggestConclusion,
  type ConclusionInput,
  type SrmVariant,
} from "../src/reports/analyze";

/**
 * SRM expected shares come from the variant sub-intervals, not from dead
 * reckoning. These fixtures pin the two unallocated modes and the guardrail /
 * conclusion priority order so a report can never silently pick the wrong
 * verdict.
 */
describe("computeSrm", () => {
  // Control owns [0, 40), treatment [40, 80), and [80, 100) is unallocated.
  const variants: SrmVariant[] = [
    { key: "control", subStart: 0, subEnd: 40, isControl: true },
    { key: "treatment", subStart: 40, subEnd: 80, isControl: false },
  ];

  it("folds the uncovered range into control when unallocated is control", () => {
    const aligned = computeSrm(
      variants,
      0,
      100,
      "control",
      new Map([
        ["control", 600],
        ["treatment", 400],
      ]),
    );

    expect(aligned.available).toBe(true);
    expect(aligned.expected).toEqual([
      { variant_key: "control", share: 0.6 },
      { variant_key: "treatment", share: 0.4 },
    ]);
    expect(aligned.observed).toEqual([
      { variant_key: "control", count: 600 },
      { variant_key: "treatment", count: 400 },
    ]);
    expect(aligned.df).toBe(1);
    expect(aligned.breached).toBe(false);
  });

  it("flags a skewed split as breached", () => {
    const skewed = computeSrm(
      variants,
      0,
      100,
      "control",
      new Map([
        ["control", 500],
        ["treatment", 500],
      ]),
    );

    expect(skewed.available).toBe(true);
    expect(skewed.p).not.toBeNull();
    expect(skewed.p!).toBeLessThan(0.05);
    expect(skewed.breached).toBe(true);
  });

  it("ignores the uncovered range when unallocated is none", () => {
    const result = computeSrm(
      variants,
      0,
      100,
      "none",
      new Map([
        ["control", 500],
        ["treatment", 500],
      ]),
    );

    // Only [0, 80) counts, so the two variants split 50/50.
    expect(result.expected).toEqual([
      { variant_key: "control", share: 0.5 },
      { variant_key: "treatment", share: 0.5 },
    ]);
    expect(result.breached).toBe(false);
  });

  it("is unavailable when no exposure denominators were observed", () => {
    const result = computeSrm(variants, 0, 100, "control", new Map());

    expect(result.available).toBe(false);
    expect(result.chi2).toBeNull();
    expect(result.p).toBeNull();
    expect(result.breached).toBe(false);
  });
});

describe("evaluateGuardrail", () => {
  const higher = { direction: "higher_better" as const, isGuardrail: true as const };
  const lower = { direction: "lower_better" as const, isGuardrail: true as const };

  it("breaches when a higher_better guardrail drops significantly", () => {
    expect(
      evaluateGuardrail(
        higher,
        { value: 0.12, denominator: 1000 },
        { value: 0.1, denominator: 1000 },
        0.01,
      ),
    ).toBe(true);
  });

  it("breaches when a lower_better guardrail rises significantly", () => {
    expect(
      evaluateGuardrail(
        lower,
        { value: 0.05, denominator: 1000 },
        { value: 0.08, denominator: 1000 },
        0.01,
      ),
    ).toBe(true);
  });

  it("does not breach on a non-significant p-value", () => {
    expect(
      evaluateGuardrail(
        higher,
        { value: 0.12, denominator: 1000 },
        { value: 0.05, denominator: 1000 },
        0.2,
      ),
    ).toBe(false);
    expect(
      evaluateGuardrail(
        higher,
        { value: 0.12, denominator: 1000 },
        { value: 0.05, denominator: 1000 },
        null,
      ),
    ).toBe(false);
  });

  it("does not breach when the movement is in the good direction", () => {
    expect(
      evaluateGuardrail(
        higher,
        { value: 0.12, denominator: 1000 },
        { value: 0.15, denominator: 1000 },
        0.01,
      ),
    ).toBe(false);
    expect(
      evaluateGuardrail(
        lower,
        { value: 0.05, denominator: 1000 },
        { value: 0.03, denominator: 1000 },
        0.01,
      ),
    ).toBe(false);
  });

  it("is not testable with a missing value or a zero denominator", () => {
    expect(
      evaluateGuardrail(
        higher,
        { value: null, denominator: 1000 },
        { value: 0.1, denominator: 1000 },
        0.01,
      ),
    ).toBe(false);
    expect(
      evaluateGuardrail(
        higher,
        { value: 0.12, denominator: 0 },
        { value: 0.1, denominator: 1000 },
        0.01,
      ),
    ).toBe(false);
  });
});

describe("suggestConclusion", () => {
  const base: ConclusionInput = {
    srmBreached: false,
    guardrailBreaches: [],
    primary: {
      controlValue: 0.1,
      variants: [],
    },
  };

  it("lets an SRM breach suppress every other verdict", () => {
    const result = suggestConclusion({
      ...base,
      srmBreached: true,
      guardrailBreaches: [{ name: "error_rate" }],
      primary: {
        controlValue: 0.1,
        variants: [
          {
            key: "treatment",
            value: 0.2,
            p: 0.001,
            direction: "higher_better",
            upliftRel: 1,
          },
        ],
      },
    });

    expect(result.type).toBe("investigate");
    expect(result.text).toContain("数据异常");
  });

  it("lets a guardrail breach suppress a rollout", () => {
    const result = suggestConclusion({
      ...base,
      guardrailBreaches: [{ name: "error_rate" }],
      primary: {
        controlValue: 0.1,
        variants: [
          {
            key: "treatment",
            value: 0.2,
            p: 0.001,
            direction: "higher_better",
            upliftRel: 1,
          },
        ],
      },
    });

    expect(result.type).toBe("rollback");
    expect(result.text).toContain("error_rate");
    expect(result.text).toContain("建议回滚");
  });

  it("rolls out the best significant variant when no guardrail breached", () => {
    const result = suggestConclusion({
      ...base,
      primary: {
        controlValue: 0.1,
        variants: [
          {
            key: "treatment-a",
            value: 0.12,
            p: 0.02,
            direction: "higher_better",
            upliftRel: 0.2,
          },
          {
            key: "treatment-b",
            value: 0.13,
            p: 0.01,
            direction: "higher_better",
            upliftRel: 0.3,
          },
          {
            key: "treatment-c",
            value: 0.11,
            p: 0.4,
            direction: "higher_better",
            upliftRel: 0.1,
          },
        ],
      },
    });

    expect(result.type).toBe("rollout");
    expect(result.variant_key).toBe("treatment-b");
    expect(result.text).toContain("treatment-b");
    expect(result.text).toContain("30%");
  });

  it("omits relative uplift from the rollout text when control value is zero", () => {
    const result = suggestConclusion({
      ...base,
      primary: {
        controlValue: 0,
        variants: [
          {
            key: "treatment-a",
            value: 0.02,
            p: 0.01,
            direction: "higher_better",
            upliftRel: null,
          },
        ],
      },
    });

    expect(result.type).toBe("rollout");
    expect(result.variant_key).toBe("treatment-a");
    expect(result.text).toContain("treatment-a");
    expect(result.text).toContain("建议放量");
    expect(result.text).not.toContain("uplift rel");
    expect(result.text).not.toContain("—");
  });

  it("rolls back when every non-control variant is significantly worse", () => {
    const result = suggestConclusion({
      ...base,
      primary: {
        controlValue: 0.1,
        variants: [
          {
            key: "treatment-a",
            value: 0.08,
            p: 0.01,
            direction: "higher_better",
            upliftRel: -0.2,
          },
          {
            key: "treatment-b",
            value: 0.07,
            p: 0.03,
            direction: "higher_better",
            upliftRel: -0.3,
          },
        ],
      },
    });

    expect(result.type).toBe("rollback");
    expect(result.text).toContain("主指标显著恶化");
  });

  it("extends when the evidence is insufficient", () => {
    const result = suggestConclusion(base);

    expect(result.type).toBe("extend");
    expect(result.text).toContain("证据不足");
  });
});
