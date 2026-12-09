import { readFileSync } from "node:fs";
import { validate } from "./validate.mjs";

const analysisPlanSchema = JSON.parse(
  readFileSync(
    new URL("./schemas/analysis-plan.schema.json", import.meta.url),
    "utf8",
  ),
);

const ISO_DATE_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoDateTime(value) {
  return ISO_DATE_TIME.test(value) && Number.isFinite(Date.parse(value));
}

function boundErrors(plan) {
  const errors = [];

  if (typeof plan.alpha === "number" && !(plan.alpha > 0 && plan.alpha < 1)) {
    errors.push("$.alpha: must be greater than 0 and less than 1");
  }

  if (typeof plan.power === "number" && !(plan.power > 0 && plan.power < 1)) {
    errors.push("$.power: must be greater than 0 and less than 1");
  }

  if (typeof plan.mde === "number" && !(plan.mde > 0)) {
    errors.push("$.mde: must be greater than 0");
  }

  return errors;
}

function statusErrors(plan) {
  const errors = [];

  if (plan.status === "approved") {
    if (typeof plan.approved_by !== "string" || plan.approved_by.length === 0) {
      errors.push('$.approved_by: required when $.status is "approved"');
    }
    if (typeof plan.approved_at !== "string" || plan.approved_at.length === 0) {
      errors.push('$.approved_at: required when $.status is "approved"');
    }
  }

  if (plan.status === "amended") {
    if (
      typeof plan.change_reason !== "string" ||
      plan.change_reason.length === 0
    ) {
      errors.push('$.change_reason: required when $.status is "amended"');
    }
  }

  if (typeof plan.approved_at === "string" && !isIsoDateTime(plan.approved_at)) {
    errors.push("$.approved_at: expected an ISO 8601 date-time");
  }

  return errors;
}

function metricIdErrors(plan) {
  const errors = [];

  if (typeof plan.primary_metric_id !== "string") return errors;

  for (const [field, ids] of [
    ["guardrail_metric_ids", plan.guardrail_metric_ids],
    ["secondary_metric_ids", plan.secondary_metric_ids],
  ]) {
    if (Array.isArray(ids) && ids.includes(plan.primary_metric_id)) {
      errors.push(
        `$.${field}: must not include primary metric "${plan.primary_metric_id}"`,
      );
    }
  }

  return errors;
}

function confirmatorySliceErrors(slices) {
  if (!Array.isArray(slices)) return [];

  const errors = [];

  if (slices.length > 5) {
    errors.push("$.confirmatory_slices: expected at most 5 item(s)");
  }

  const seenDimensions = new Set();
  slices.forEach((slice, index) => {
    if (!isPlainObject(slice) || typeof slice.dimension !== "string") return;

    if (seenDimensions.has(slice.dimension)) {
      errors.push(
        `$.confirmatory_slices[${index}].dimension: duplicate dimension "${slice.dimension}"`,
      );
    } else {
      seenDimensions.add(slice.dimension);
    }
  });

  return errors;
}

function qjPlanErrors(qjPlan) {
  if (!isPlainObject(qjPlan)) return [];

  const errors = [];

  if (Array.isArray(qjPlan.metrics)) {
    const ndcgCount = qjPlan.metrics.filter(
      (metric) => metric === "ndcg@10",
    ).length;
    if (ndcgCount !== 1) {
      errors.push(
        '$.qj_relevance_plan.metrics: must include "ndcg@10" exactly once',
      );
    }
  }

  if (qjPlan.mode === "guardrail") {
    if (!Object.hasOwn(qjPlan, "threshold")) {
      errors.push(
        '$.qj_relevance_plan.threshold: required when $.qj_relevance_plan.mode is "guardrail"',
      );
    }
    if (!Object.hasOwn(qjPlan, "min_coverage")) {
      errors.push(
        '$.qj_relevance_plan.min_coverage: required when $.qj_relevance_plan.mode is "guardrail"',
      );
    }
  }

  if (qjPlan.mode === "diagnostic" && Object.hasOwn(qjPlan, "threshold")) {
    errors.push(
      '$.qj_relevance_plan.threshold: not allowed when $.qj_relevance_plan.mode is "diagnostic"',
    );
  }

  if (typeof qjPlan.threshold === "number" && !(qjPlan.threshold < 0)) {
    errors.push("$.qj_relevance_plan.threshold: must be less than 0");
  }

  return errors;
}

function designErrors(plan) {
  const errors = [];

  if (
    isPlainObject(plan.holdout) &&
    plan.holdout.mode === "none" &&
    plan.status === "approved" &&
    plan.holdout.waived !== true
  ) {
    errors.push(
      '$.holdout.waived: required when $.holdout.mode is "none" and $.status is "approved"',
    );
  }

  if (plan.analysis_unit === "query" && plan.weighting === "unit") {
    errors.push(
      '$.weighting: must be "query" or "impression" when $.analysis_unit is "query"',
    );
  }

  return errors;
}

export function validateAnalysisPlan(value) {
  const errors = [];

  const schemaResult = validate(analysisPlanSchema, value);
  if (!schemaResult.ok) errors.push(...schemaResult.errors);

  if (isPlainObject(value)) {
    errors.push(...boundErrors(value));
    errors.push(...statusErrors(value));
    errors.push(...metricIdErrors(value));
    errors.push(...confirmatorySliceErrors(value.confirmatory_slices));
    errors.push(...qjPlanErrors(value.qj_relevance_plan));
    errors.push(...designErrors(value));
  }

  const uniqueErrors = [...new Set(errors)];
  return uniqueErrors.length === 0
    ? { ok: true }
    : { ok: false, errors: uniqueErrors };
}
