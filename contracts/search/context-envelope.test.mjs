import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { queryHash } from "./query-identity.mjs";
import { validateContext, assertValidContext } from "./context-envelope.mjs";

const example = JSON.parse(
  readFileSync(
    new URL("./examples/context-envelope.json", import.meta.url),
    "utf8",
  ),
);

function clone(value) {
  return structuredClone(value);
}

test("valid example passes", () => {
  assert.deepEqual(validateContext(example), { ok: true });
  assert.doesNotThrow(() => assertValidContext(example));
});

test("assigned true without experiment_id fails at $.experiment_id", () => {
  const value = clone(example);
  delete value.experiment_id;

  const result = validateContext(value);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /\$\.experiment_id/);
  assert.throws(() => assertValidContext(value), /\$\.experiment_id/);
});

test("assigned true without variant_key fails at $.variant_key", () => {
  const value = clone(example);
  delete value.variant_key;

  const result = validateContext(value);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /\$\.variant_key/);
  assert.throws(() => assertValidContext(value), /\$\.variant_key/);
});

test("assigned attribution ids must be non-empty", () => {
  for (const field of ["experiment_id", "variant_key", "layer_id"]) {
    const value = clone(example);
    value[field] = "";

    const result = validateContext(value);
    assert.equal(result.ok, false, field);
    assert.match(
      result.errors.join("\n"),
      new RegExp(
        `\\$\\.${field}: expected at least 1 character\\(s\\)`,
      ),
      field,
    );
  }
});

test("empty query_set_id fails minLength", () => {
  const value = clone(example);
  value.query_set_id = "";

  const result = validateContext(value);
  assert.equal(result.ok, false);
  assert.match(
    result.errors.join("\n"),
    /\$\.query_set_id: expected at least 1 character\(s\)/,
  );
});

test("triggered true without assigned fails", () => {
  const value = clone(example);
  delete value.assigned;

  const result = validateContext(value);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /\$\.triggered/);
});

test("unit_type query without query_hash fails", () => {
  const value = clone(example);
  delete value.query;
  delete value.query_hash;

  const result = validateContext(value);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /\$\.query_hash/);
});

test("redacted context omits query and keeps only query_hash", () => {
  const value = clone(example);
  delete value.query;

  assert.deepEqual(validateContext(value), { ok: true });
});

test("query with a mismatched hash fails", () => {
  const value = clone(example);
  value.query = "Nike Air";
  value.query_hash = queryHash("Adidas Ultraboost");

  const result = validateContext(value);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /\$\.query_hash/);
});

test("duplicate intent_types fails uniqueItems", () => {
  const value = clone(example);
  value.intent_types = ["a", "a"];

  const result = validateContext(value);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /\$\.intent_types\[1\]/);
  assert.match(result.errors.join("\n"), /duplicate/);
});

test("unknown top-level key fails additionalProperties", () => {
  const value = clone(example);
  value.surprise = true;

  const result = validateContext(value);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /\$\.surprise: unexpected property/);
});

test("frequency_bucket head with exploration intent passes", () => {
  const value = clone(example);
  value.frequency_bucket = "head";
  value.intent_types = ["exploration"];

  assert.deepEqual(validateContext(value), { ok: true });
});

test("category-browse context passes without query_hash", () => {
  const value = {
    version: 1,
    request_id: "req_cat_01",
    unit_id: "cat_digital",
    unit_type: "request",
    category_id: "digital",
    ts: 1765000000000,
  };

  assert.deepEqual(validateContext(value), { ok: true });
});

test("query_set_id without query_hash fails", () => {
  const value = clone(example);
  value.unit_type = "request";
  delete value.query;
  delete value.query_hash;
  value.query_set_id = "qs_01";

  const result = validateContext(value);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /\$\.query_hash/);
  assert.match(result.errors.join("\n"), /query_set_id/);
});
