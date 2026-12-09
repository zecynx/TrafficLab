import { readFileSync } from "node:fs";
import { validate } from "./validate.mjs";
import { queryHash } from "./query-identity.mjs";

const schema = JSON.parse(
  readFileSync(
    new URL("./schemas/context-envelope.schema.json", import.meta.url),
    "utf8",
  ),
);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Redaction contract: a context that does not carry raw query text sends only
// the canonical `query_hash`. If `query` is present it must hash to
// `query_hash`; redacted text that does not reproduce the canonical hash is
// invalid, so a redacted context must omit `query` entirely.

function semanticErrors(value) {
  if (!isPlainObject(value)) return [];

  const errors = [];

  if (value.assigned === true) {
    if (value.eligible !== true) {
      errors.push("$.eligible: must be true when $.assigned is true");
    }
    if (!Object.hasOwn(value, "experiment_id")) {
      errors.push("$.experiment_id: required when $.assigned is true");
    }
    if (!Object.hasOwn(value, "variant_key")) {
      errors.push("$.variant_key: required when $.assigned is true");
    }
  }

  if (value.triggered === true && value.assigned !== true) {
    errors.push("$.triggered: requires $.assigned to be true");
  }

  const requiresHash =
    Object.hasOwn(value, "query") ||
    value.unit_type === "query" ||
    Object.hasOwn(value, "query_set_id");

  if (requiresHash && !Object.hasOwn(value, "query_hash")) {
    errors.push(
      '$.query_hash: required when query, query_set_id, or unit_type "query" is present',
    );
  }

  if (
    typeof value.query === "string" &&
    typeof value.query_hash === "string" &&
    value.query_hash !== queryHash(value.query)
  ) {
    errors.push("$.query_hash: does not match query");
  }

  return errors;
}

export function validateContext(value) {
  const result = validate(schema, value);
  const errors = result.ok ? [] : result.errors.slice();
  errors.push(...semanticErrors(value));
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export function assertValidContext(value) {
  const result = validateContext(value);
  if (!result.ok) {
    throw new Error(`invalid search context:\n${result.errors.join("\n")}`);
  }
}
