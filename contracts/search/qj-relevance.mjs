import { readFileSync } from "node:fs";
import { validate } from "./validate.mjs";

const qjRelevanceSchema = JSON.parse(
  readFileSync(
    new URL("./schemas/qj-relevance.schema.json", import.meta.url),
    "utf8",
  ),
);

const COVERAGE_TOLERANCE = 1e-9;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function runErrors(value) {
  if (!Array.isArray(value.runs)) return [];

  const errors = [];
  const variantKeys = new Set();
  let controlCount = 0;

  value.runs.forEach((run, index) => {
    if (!isPlainObject(run)) return;

    const path = `$.runs[${index}]`;

    if (run.is_control === true) controlCount += 1;

    if (typeof run.variant_key === "string") {
      if (variantKeys.has(run.variant_key)) {
        errors.push(
          `${path}.variant_key: duplicate variant key "${run.variant_key}"`,
        );
      } else {
        variantKeys.add(run.variant_key);
      }
    }

    if (
      Object.hasOwn(run, "query_set_id") &&
      run.query_set_id !== value.query_set_id
    ) {
      errors.push(`${path}.query_set_id: must equal $.query_set_id`);
    }

    if (
      Object.hasOwn(run, "query_set_version") &&
      run.query_set_version !== value.query_set_version
    ) {
      errors.push(`${path}.query_set_version: must equal $.query_set_version`);
    }

    if (
      Number.isInteger(run.judged_queries) &&
      Number.isInteger(value.frozen_query_count) &&
      run.judged_queries > value.frozen_query_count
    ) {
      errors.push(
        `${path}.judged_queries: must not exceed $.frozen_query_count`,
      );
    }
  });

  if (controlCount !== 1) {
    errors.push("$.runs: expected exactly one run with is_control true");
  }

  return errors;
}

function coverageErrors(value) {
  if (
    !Array.isArray(value.runs) ||
    value.runs.length === 0 ||
    !Number.isInteger(value.frozen_query_count) ||
    value.frozen_query_count < 1
  ) {
    return [];
  }

  const judged = value.runs.map((run) =>
    isPlainObject(run) ? run.judged_queries : undefined,
  );
  if (
    !judged.every((count) => Number.isInteger(count) && count >= 0)
  ) {
    return [];
  }

  const errors = [];
  const minJudged = Math.min(...judged);
  const anyPartial = judged.some(
    (count) => count < value.frozen_query_count,
  );
  const expectedCoverage = minJudged / value.frozen_query_count;

  if (anyPartial) {
    if (value.paired !== false) {
      errors.push(
        "$.paired: must be false when any run has judged_queries < $.frozen_query_count",
      );
    }
    if (value.verdict !== "insufficient_data") {
      errors.push(
        '$.verdict: must be "insufficient_data" when any run has judged_queries < $.frozen_query_count',
      );
    }
    if (value.decision_impact !== "none") {
      errors.push(
        '$.decision_impact: must be "none" when any run has judged_queries < $.frozen_query_count',
      );
    }
  }

  if (
    typeof value.relevance_coverage === "number" &&
    Math.abs(value.relevance_coverage - expectedCoverage) > COVERAGE_TOLERANCE
  ) {
    errors.push(
      `$.relevance_coverage: expected ${expectedCoverage}, got ${value.relevance_coverage}`,
    );
  }

  return errors;
}

function modeErrors(value) {
  const errors = [];

  if (value.mode === "guardrail") {
    if (!Object.hasOwn(value, "threshold")) {
      errors.push('$.threshold: required when $.mode is "guardrail"');
    }
    if (!Object.hasOwn(value, "min_coverage")) {
      errors.push('$.min_coverage: required when $.mode is "guardrail"');
    }
  }

  if (value.mode === "diagnostic") {
    if (Object.hasOwn(value, "threshold")) {
      errors.push('$.threshold: not allowed when $.mode is "diagnostic"');
    }
    if (value.decision_impact !== "none") {
      errors.push('$.decision_impact: must be "none" when $.mode is "diagnostic"');
    }
  }

  if (typeof value.threshold === "number" && !(value.threshold < 0)) {
    errors.push("$.threshold: must be less than 0");
  }

  if (value.decision_impact === "investigate_relevance") {
    if (value.mode !== "guardrail") {
      errors.push(
        '$.decision_impact: "investigate_relevance" requires $.mode "guardrail"',
      );
    }
    if (value.verdict !== "regressed") {
      errors.push(
        '$.decision_impact: "investigate_relevance" requires $.verdict "regressed"',
      );
    }
    if (
      typeof value.relevance_coverage === "number" &&
      typeof value.min_coverage === "number" &&
      value.relevance_coverage < value.min_coverage
    ) {
      errors.push(
        '$.decision_impact: "investigate_relevance" requires relevance_coverage >= min_coverage',
      );
    }
  }

  if (
    value.mode === "guardrail" &&
    value.verdict === "regressed" &&
    typeof value.relevance_coverage === "number" &&
    typeof value.min_coverage === "number" &&
    value.relevance_coverage >= value.min_coverage &&
    value.decision_impact !== "investigate_relevance"
  ) {
    errors.push(
      '$.decision_impact: must be "investigate_relevance" when $.mode is "guardrail", $.verdict is "regressed", and relevance_coverage >= min_coverage',
    );
  }

  return errors;
}

function perQueryErrors(value) {
  if (value.per_query_available !== false || !Array.isArray(value.runs)) {
    return [];
  }

  const errors = [];

  value.runs.forEach((run, index) => {
    if (!isPlainObject(run) || !isPlainObject(run.metrics)) return;

    const byIntent = run.metrics.by_intent;
    if (Array.isArray(byIntent) && byIntent.length > 0) {
      errors.push(
        `$.runs[${index}].metrics.by_intent: must be absent or empty when $.per_query_available is false`,
      );
    }
  });

  return errors;
}

export function validateQjRelevance(value) {
  const errors = [];

  const schemaResult = validate(qjRelevanceSchema, value);
  if (!schemaResult.ok) errors.push(...schemaResult.errors);

  if (isPlainObject(value)) {
    errors.push(...runErrors(value));
    errors.push(...coverageErrors(value));
    errors.push(...modeErrors(value));
    errors.push(...perQueryErrors(value));
  }

  const uniqueErrors = [...new Set(errors)];
  return uniqueErrors.length === 0
    ? { ok: true }
    : { ok: false, errors: uniqueErrors };
}
