import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateAnalysisPlan } from "./analysis-plan.mjs";

function readJson(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
}

const analysisPlanExample = readJson("./examples/analysis-plan.json");

function clone(value) {
  return structuredClone(value);
}

function errorsOf(result) {
  assert.equal(result.ok, false);
  assert.equal(Array.isArray(result.errors), true);
  return result.errors.join("\n");
}

test("valid approved plan with random holdout passes", () => {
  assert.deepEqual(validateAnalysisPlan(analysisPlanExample), { ok: true });

  assert.equal(analysisPlanExample.version, 1);
  assert.equal(analysisPlanExample.analysis_plan_version, 1);
  assert.equal(analysisPlanExample.status, "approved");
  assert.equal(analysisPlanExample.holdout.mode, "random");
  assert.equal(analysisPlanExample.qj_relevance_plan.mode, "guardrail");
  assert.equal(analysisPlanExample.qj_relevance_plan.threshold, -0.02);
});

test("six confirmatory slices fail", () => {
  const plan = clone(analysisPlanExample);
  plan.confirmatory_slices = [
    "query_set",
    "category_l1",
    "intent_type",
    "device",
    "market",
    "frequency_bucket",
  ].map((dimension) => ({ dimension }));

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.confirmatory_slices: expected at most 5 item\(s\)/,
  );
});

test("duplicate confirmatory slice dimensions fail", () => {
  const plan = clone(analysisPlanExample);
  plan.confirmatory_slices.push({ dimension: "query_set" });

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.confirmatory_slices\[3\]\.dimension: duplicate dimension "query_set"/,
  );
});

test("QJ threshold of 0, power of 1, and mde of 0 fail the strict bounds", () => {
  const zeroThreshold = clone(analysisPlanExample);
  zeroThreshold.qj_relevance_plan.threshold = 0;
  assert.match(
    errorsOf(validateAnalysisPlan(zeroThreshold)),
    /\$\.qj_relevance_plan\.threshold: must be less than 0/,
  );

  const fullPower = clone(analysisPlanExample);
  fullPower.power = 1;
  assert.match(
    errorsOf(validateAnalysisPlan(fullPower)),
    /\$\.power: must be greater than 0 and less than 1/,
  );

  const zeroMde = clone(analysisPlanExample);
  zeroMde.mde = 0;
  assert.match(
    errorsOf(validateAnalysisPlan(zeroMde)),
    /\$\.mde: must be greater than 0/,
  );
});

test("primary metric in guardrails fails", () => {
  const plan = clone(analysisPlanExample);
  plan.guardrail_metric_ids = [
    ...plan.guardrail_metric_ids,
    plan.primary_metric_id,
  ];

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.guardrail_metric_ids: must not include primary metric "search_conversion"/,
  );
});

test("approved status without approved_by or approved_at fails", () => {
  for (const field of ["approved_by", "approved_at"]) {
    const plan = clone(analysisPlanExample);
    delete plan[field];

    assert.match(
      errorsOf(validateAnalysisPlan(plan)),
      new RegExp(`\\$\\.${field}: required when \\$\\.status is "approved"`),
      field,
    );
  }
});

test("amended status without change_reason fails", () => {
  const plan = clone(analysisPlanExample);
  plan.status = "amended";
  delete plan.change_reason;

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.change_reason: required when \$\.status is "amended"/,
  );
});

test("guardrail QJ plan missing threshold fails", () => {
  const plan = clone(analysisPlanExample);
  delete plan.qj_relevance_plan.threshold;

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.qj_relevance_plan\.threshold: required when \$\.qj_relevance_plan\.mode is "guardrail"/,
  );
});

test("diagnostic QJ plan with threshold fails", () => {
  const plan = clone(analysisPlanExample);
  plan.qj_relevance_plan.mode = "diagnostic";

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.qj_relevance_plan\.threshold: not allowed when \$\.qj_relevance_plan\.mode is "diagnostic"/,
  );
});

test("approved plan with holdout none and no waiver fails", () => {
  const plan = clone(analysisPlanExample);
  plan.holdout = { mode: "none" };

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.holdout\.waived: required when \$\.holdout\.mode is "none" and \$\.status is "approved"/,
  );
});

test("query analysis unit with unit weighting fails", () => {
  const plan = clone(analysisPlanExample);
  plan.weighting = "unit";

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.weighting: must be "query" or "impression" when \$\.analysis_unit is "query"/,
  );
});

test("alpha of 1 fails the strict bound", () => {
  const plan = clone(analysisPlanExample);
  plan.alpha = 1;

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.alpha: must be greater than 0 and less than 1/,
  );
});

test("missing analysis_plan_version fails", () => {
  const plan = clone(analysisPlanExample);
  delete plan.analysis_plan_version;

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.analysis_plan_version: required property missing/,
  );
});

test("QJ metrics without ndcg@10 fails", () => {
  const plan = clone(analysisPlanExample);
  plan.qj_relevance_plan.metrics = plan.qj_relevance_plan.metrics.filter(
    (metric) => metric !== "ndcg@10",
  );

  assert.match(
    errorsOf(validateAnalysisPlan(plan)),
    /\$\.qj_relevance_plan\.metrics: must include "ndcg@10" exactly once/,
  );
});
