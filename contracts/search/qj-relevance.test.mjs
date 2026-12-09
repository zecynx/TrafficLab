import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateQjRelevance } from "./qj-relevance.mjs";

function readJson(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
}

const qjRelevanceExample = readJson("./examples/qj-relevance.json");

function clone(value) {
  return structuredClone(value);
}

function errorsOf(result) {
  assert.equal(result.ok, false);
  assert.equal(Array.isArray(result.errors), true);
  return result.errors.join("\n");
}

test("valid paired guardrail example with full coverage passes", () => {
  assert.deepEqual(validateQjRelevance(qjRelevanceExample), { ok: true });

  assert.equal(qjRelevanceExample.version, 1);
  assert.equal(qjRelevanceExample.experiment_id, "exp_search_v1");
  assert.equal(qjRelevanceExample.batch, 1);
  assert.equal(qjRelevanceExample.query_set_id, "qs_head_2026_12");
  assert.equal(qjRelevanceExample.query_set_version, 1);
  assert.equal(qjRelevanceExample.frozen_query_count, 1000);
  assert.equal(qjRelevanceExample.paired, true);
  assert.equal(qjRelevanceExample.mode, "guardrail");
  assert.equal(qjRelevanceExample.threshold, -0.02);
  assert.equal(qjRelevanceExample.min_coverage, 0.9);
  assert.equal(qjRelevanceExample.per_query_available, true);
  assert.equal(qjRelevanceExample.runs.length, 2);
  assert.deepEqual(
    qjRelevanceExample.runs.map((run) => run.variant_key),
    ["control", "treatment"],
  );
  assert.deepEqual(
    qjRelevanceExample.runs.map((run) => run.is_control),
    [true, false],
  );
  assert.deepEqual(
    qjRelevanceExample.runs.map((run) => run.judged_queries),
    [1000, 1000],
  );
  assert.deepEqual(
    qjRelevanceExample.runs.map((run) => run.metrics.ndcg["10"]),
    [0.72, 0.69],
  );
  assert.deepEqual(
    qjRelevanceExample.runs[0].metrics.by_category.map(
      (slice) => slice.category_id,
    ),
    ["digital", "apparel"],
  );
  assert.deepEqual(
    qjRelevanceExample.runs[0].metrics.by_intent.map(
      (slice) => slice.intent_type,
    ),
    ["target_finding", "exploration"],
  );
  assert.deepEqual(
    qjRelevanceExample.runs[0].metrics.by_frequency.map(
      (slice) => slice.frequency_bucket,
    ),
    ["head", "torso", "tail"],
  );
  assert.equal(qjRelevanceExample.relevance_coverage, 1.0);
  assert.equal(qjRelevanceExample.online_coverage, 0.42);
  assert.equal(qjRelevanceExample.verdict, "regressed");
  assert.equal(qjRelevanceExample.decision_impact, "investigate_relevance");
});

test("partial judged queries force insufficient_data and cannot stay paired", () => {
  const partial = clone(qjRelevanceExample);
  partial.runs[1].judged_queries = 900;
  partial.paired = false;
  partial.verdict = "insufficient_data";
  partial.relevance_coverage = 0.9;
  partial.decision_impact = "none";

  assert.deepEqual(validateQjRelevance(partial), { ok: true });

  const stillPaired = clone(partial);
  stillPaired.paired = true;

  assert.match(
    errorsOf(validateQjRelevance(stillPaired)),
    /\$\.paired: must be false when any run has judged_queries < \$\.frozen_query_count/,
  );

  const stillRegressed = clone(partial);
  stillRegressed.verdict = "regressed";

  assert.match(
    errorsOf(validateQjRelevance(stillRegressed)),
    /\$\.verdict: must be "insufficient_data" when any run has judged_queries < \$\.frozen_query_count/,
  );
});

test("partial coverage cannot escalate decision impact", () => {
  const partialEscalated = clone(qjRelevanceExample);
  partialEscalated.runs[1].judged_queries = 900;
  partialEscalated.paired = false;
  partialEscalated.verdict = "insufficient_data";
  partialEscalated.relevance_coverage = 0.9;
  partialEscalated.decision_impact = "investigate_relevance";

  assert.match(
    errorsOf(validateQjRelevance(partialEscalated)),
    /\$\.decision_impact: must be "none" when any run has judged_queries < \$\.frozen_query_count/,
  );

  const partialPaired = clone(partialEscalated);
  partialPaired.decision_impact = "none";
  partialPaired.paired = true;

  assert.match(
    errorsOf(validateQjRelevance(partialPaired)),
    /\$\.paired: must be false when any run has judged_queries < \$\.frozen_query_count/,
  );
});

test("run set without exactly one control fails", () => {
  const noControl = clone(qjRelevanceExample);
  noControl.runs[0].is_control = false;

  assert.match(
    errorsOf(validateQjRelevance(noControl)),
    /\$\.runs: expected exactly one run with is_control true/,
  );

  const twoControls = clone(qjRelevanceExample);
  twoControls.runs[1].is_control = true;

  assert.match(
    errorsOf(validateQjRelevance(twoControls)),
    /\$\.runs: expected exactly one run with is_control true/,
  );
});

test("duplicate variant keys fail", () => {
  const duplicate = clone(qjRelevanceExample);
  duplicate.runs[1].variant_key = duplicate.runs[0].variant_key;

  assert.match(
    errorsOf(validateQjRelevance(duplicate)),
    /\$\.runs\[1\]\.variant_key: duplicate variant key "control"/,
  );
});

test("per-run query set identity must match the top level", () => {
  const versionMismatch = clone(qjRelevanceExample);
  versionMismatch.runs[1].query_set_version = 2;

  assert.match(
    errorsOf(validateQjRelevance(versionMismatch)),
    /\$\.runs\[1\]\.query_set_version: must equal \$\.query_set_version/,
  );

  const idMismatch = clone(qjRelevanceExample);
  idMismatch.runs[1].query_set_id = "qs_other_2026_12";

  assert.match(
    errorsOf(validateQjRelevance(idMismatch)),
    /\$\.runs\[1\]\.query_set_id: must equal \$\.query_set_id/,
  );
});

test("relevance_coverage must equal min judged over frozen queries", () => {
  const wrongFullCoverage = clone(qjRelevanceExample);
  wrongFullCoverage.relevance_coverage = 0.99;

  assert.match(
    errorsOf(validateQjRelevance(wrongFullCoverage)),
    /\$\.relevance_coverage: expected 1, got 0\.99/,
  );

  const wrongPartialCoverage = clone(qjRelevanceExample);
  wrongPartialCoverage.runs[1].judged_queries = 900;
  wrongPartialCoverage.paired = false;
  wrongPartialCoverage.verdict = "insufficient_data";
  wrongPartialCoverage.decision_impact = "none";
  wrongPartialCoverage.relevance_coverage = 1.0;

  assert.match(
    errorsOf(validateQjRelevance(wrongPartialCoverage)),
    /\$\.relevance_coverage: expected 0\.9, got 1/,
  );
});

test("guardrail regression at full coverage requires investigate_relevance", () => {
  assert.deepEqual(validateQjRelevance(qjRelevanceExample), { ok: true });

  const ignored = clone(qjRelevanceExample);
  ignored.decision_impact = "none";

  assert.match(
    errorsOf(validateQjRelevance(ignored)),
    /\$\.decision_impact: must be "investigate_relevance" when \$\.mode is "guardrail", \$\.verdict is "regressed", and relevance_coverage >= min_coverage/,
  );

  const notRegressed = clone(qjRelevanceExample);
  notRegressed.verdict = "improved";
  notRegressed.decision_impact = "investigate_relevance";

  assert.match(
    errorsOf(validateQjRelevance(notRegressed)),
    /\$\.decision_impact: "investigate_relevance" requires \$\.verdict "regressed"/,
  );

  const belowMinimumCoverage = clone(qjRelevanceExample);
  belowMinimumCoverage.runs[1].judged_queries = 950;
  belowMinimumCoverage.paired = false;
  belowMinimumCoverage.relevance_coverage = 0.95;
  belowMinimumCoverage.verdict = "insufficient_data";
  belowMinimumCoverage.decision_impact = "none";

  assert.deepEqual(validateQjRelevance(belowMinimumCoverage), { ok: true });
  assert.equal(belowMinimumCoverage.paired, false);
  assert.equal(belowMinimumCoverage.verdict, "insufficient_data");
  assert.equal(belowMinimumCoverage.decision_impact, "none");
});

test("diagnostic regression must not set a threshold or escalate impact", () => {
  const diagnostic = clone(qjRelevanceExample);
  diagnostic.mode = "diagnostic";
  diagnostic.decision_impact = "none";
  delete diagnostic.threshold;
  delete diagnostic.min_coverage;

  assert.deepEqual(validateQjRelevance(diagnostic), { ok: true });

  const escalated = clone(diagnostic);
  escalated.decision_impact = "investigate_relevance";

  assert.match(
    errorsOf(validateQjRelevance(escalated)),
    /\$\.decision_impact: must be "none" when \$\.mode is "diagnostic"/,
  );

  const withThreshold = clone(diagnostic);
  withThreshold.threshold = -0.02;

  assert.match(
    errorsOf(validateQjRelevance(withThreshold)),
    /\$\.threshold: not allowed when \$\.mode is "diagnostic"/,
  );
});

test("by_intent is rejected when per-query data is unavailable", () => {
  const noPerQuery = clone(qjRelevanceExample);
  noPerQuery.per_query_available = false;

  assert.match(
    errorsOf(validateQjRelevance(noPerQuery)),
    /\$\.runs\[0\]\.metrics\.by_intent: must be absent or empty when \$\.per_query_available is false/,
  );

  const emptyIntent = clone(noPerQuery);
  for (const run of emptyIntent.runs) run.metrics.by_intent = [];

  assert.deepEqual(validateQjRelevance(emptyIntent), { ok: true });

  const absentIntent = clone(noPerQuery);
  for (const run of absentIntent.runs) delete run.metrics.by_intent;

  assert.deepEqual(validateQjRelevance(absentIntent), { ok: true });
});

test("guardrail mode requires threshold and min_coverage", () => {
  const noThreshold = clone(qjRelevanceExample);
  delete noThreshold.threshold;

  assert.match(
    errorsOf(validateQjRelevance(noThreshold)),
    /\$\.threshold: required when \$\.mode is "guardrail"/,
  );

  const noMinCoverage = clone(qjRelevanceExample);
  delete noMinCoverage.min_coverage;

  assert.match(
    errorsOf(validateQjRelevance(noMinCoverage)),
    /\$\.min_coverage: required when \$\.mode is "guardrail"/,
  );
});

test("threshold must be strictly negative", () => {
  const zeroThreshold = clone(qjRelevanceExample);
  zeroThreshold.threshold = 0;

  assert.match(
    errorsOf(validateQjRelevance(zeroThreshold)),
    /\$\.threshold: must be less than 0/,
  );
});

test("judged_queries above the frozen count fail", () => {
  const overJudged = clone(qjRelevanceExample);
  overJudged.runs[0].judged_queries = 1001;

  assert.match(
    errorsOf(validateQjRelevance(overJudged)),
    /\$\.runs\[0\]\.judged_queries: must not exceed \$\.frozen_query_count/,
  );
});

test("schema rejects missing ndcg@10 and unexpected fields", () => {
  const missingNdcg = clone(qjRelevanceExample);
  delete missingNdcg.runs[0].metrics.ndcg["10"];

  assert.match(
    errorsOf(validateQjRelevance(missingNdcg)),
    /\$\.runs\[0\]\.metrics\.ndcg\["10"\]: required property missing/,
  );

  const extraField = clone(qjRelevanceExample);
  extraField.extra = true;

  assert.match(
    errorsOf(validateQjRelevance(extraField)),
    /\$\.extra: unexpected property/,
  );
});
