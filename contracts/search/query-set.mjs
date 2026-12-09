import { readFileSync } from "node:fs";
import { validate } from "./validate.mjs";
import { queryHash } from "./query-identity.mjs";

const metadataSchema = JSON.parse(
  readFileSync(
    new URL("./schemas/query-set.schema.json", import.meta.url),
    "utf8",
  ),
);
const entrySchema = JSON.parse(
  readFileSync(
    new URL("./schemas/query-set-entry.schema.json", import.meta.url),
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

function entrySemanticErrors(entry, index, querySetId) {
  if (!isPlainObject(entry)) return [];

  const path = `$.entries[${index}]`;
  const errors = [];

  if (
    typeof entry.query_set_id === "string" &&
    typeof querySetId === "string" &&
    entry.query_set_id !== querySetId
  ) {
    errors.push(`${path}.query_set_id: must equal $.id`);
  }

  if (
    typeof entry.query_text === "string" &&
    typeof entry.query_hash === "string"
  ) {
    if (entry.query_hash !== queryHash(entry.query_text)) {
      errors.push(`${path}.query_hash: does not match query_text`);
    }
  }

  if (Array.isArray(entry.intent_types)) {
    if (entry.intent_types.length > 5) {
      errors.push(`${path}.intent_types: expected at most 5 item(s)`);
    }

    const seen = new Set();
    entry.intent_types.forEach((intentType, intentIndex) => {
      if (typeof intentType !== "string") return;
      if (seen.has(intentType)) {
        errors.push(
          `${path}.intent_types[${intentIndex}]: duplicate intent type "${intentType}"`,
        );
      } else {
        seen.add(intentType);
      }
    });
  }

  if (entry.frequency_bucket === "intent") {
    errors.push(`${path}.frequency_bucket: "intent" is not a frequency bucket`);
  }

  return errors;
}

function holdoutErrors(holdout) {
  if (!isPlainObject(holdout)) return [];

  const errors = [];
  const requiresPositiveSize =
    holdout.mode === "random" || holdout.mode === "long_tail";

  if (holdout.mode === "random" && !Object.hasOwn(holdout, "seed")) {
    errors.push('$.holdout.seed: required when $.holdout.mode is "random"');
  }

  if (
    requiresPositiveSize &&
    !(typeof holdout.size === "number" && holdout.size > 0)
  ) {
    errors.push(
      `$.holdout.size: must be greater than 0 when $.holdout.mode is "${holdout.mode}"`,
    );
  }

  if (holdout.waived === true && holdout.mode !== "none") {
    errors.push(
      '$.holdout.waived: only allowed when $.holdout.mode is "none"',
    );
  }

  return errors;
}

function semanticErrors(metadata, entries) {
  if (!isPlainObject(metadata)) return [];

  const errors = [];

  if (
    Number.isInteger(metadata.query_count) &&
    Array.isArray(entries) &&
    metadata.query_count !== entries.length
  ) {
    errors.push(
      `$.query_count: expected ${entries.length}, got ${metadata.query_count}`,
    );
  }

  if (metadata.status === "frozen" && !Object.hasOwn(metadata, "frozen_at")) {
    errors.push('$.frozen_at: required when $.status is "frozen"');
  }

  if (
    typeof metadata.frozen_at === "string" &&
    !isIsoDateTime(metadata.frozen_at)
  ) {
    errors.push("$.frozen_at: expected an ISO 8601 date-time");
  }

  errors.push(...holdoutErrors(metadata.holdout));

  return errors;
}

export function validateQuerySet(metadata, entries) {
  const errors = [];

  if (!Array.isArray(entries)) {
    errors.push("$.entries: expected array");
  }

  const metadataResult = validate(metadataSchema, metadata);
  if (!metadataResult.ok) errors.push(...metadataResult.errors);

  if (Array.isArray(entries)) {
    entries.forEach((entry, index) => {
      const result = validate(entrySchema, entry, `$.entries[${index}]`);
      if (!result.ok) errors.push(...result.errors);
    });

    const seenHashes = new Set();
    entries.forEach((entry, index) => {
      errors.push(
        ...entrySemanticErrors(
          entry,
          index,
          isPlainObject(metadata) ? metadata.id : undefined,
        ),
      );

      if (!isPlainObject(entry) || typeof entry.query_hash !== "string") return;

      if (seenHashes.has(entry.query_hash)) {
        errors.push(
          `$.entries[${index}].query_hash: duplicate query hash "${entry.query_hash}"`,
        );
      } else {
        seenHashes.add(entry.query_hash);
      }
    });
  }

  errors.push(...semanticErrors(metadata, entries));

  const uniqueErrors = [...new Set(errors)];
  return uniqueErrors.length === 0
    ? { ok: true }
    : { ok: false, errors: uniqueErrors };
}
