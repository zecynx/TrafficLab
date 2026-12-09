import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeQuery,
  queryHash,
  QUERY_IDENTITY_VERSION,
} from "./query-identity.mjs";

const vectors = JSON.parse(
  readFileSync(new URL("./query-identity-vectors.json", import.meta.url), "utf8"),
);

test("query identity version is 1", () => {
  assert.equal(QUERY_IDENTITY_VERSION, 1);
});

test("normalization vectors match", () => {
  assert.equal(vectors.length >= 8, true);
  for (const vector of vectors) {
    assert.equal(normalizeQuery(vector.input), vector.normalized, vector.input);
  }
});

test("sha256 vectors match", () => {
  for (const vector of vectors) {
    assert.equal(queryHash(vector.input), vector.sha256, vector.input);
  }
});

test("normalization is idempotent and rejects non-strings", () => {
  assert.equal(normalizeQuery(normalizeQuery("  Nike  Air  ")), "nike air");
  assert.throws(() => normalizeQuery(42), TypeError);
});
