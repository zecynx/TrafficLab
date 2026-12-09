import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { queryHash } from "./query-identity.mjs";
import { validateQuerySet } from "./query-set.mjs";

function readJson(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
}

const metadataExample = readJson("./examples/query-set.json");
const entriesExample = readJson("./examples/query-set-entries.json");

function clone(value) {
  return structuredClone(value);
}

function errorsOf(result) {
  assert.equal(result.ok, false);
  assert.equal(Array.isArray(result.errors), true);
  return result.errors.join("\n");
}

test("valid query set metadata and entries pass", () => {
  assert.equal(metadataExample.version, 1);
  assert.equal(metadataExample.query_count, 6);
  assert.equal(entriesExample.length, metadataExample.query_count);

  assert.deepEqual(validateQuerySet(metadataExample, entriesExample), {
    ok: true,
  });

  assert.deepEqual(
    [...new Set(entriesExample.map((entry) => entry.category_id))].sort(),
    ["apparel", "digital"],
  );
  assert.deepEqual(
    [...new Set(entriesExample.flatMap((entry) => entry.intent_types))].sort(),
    ["exploration", "target_finding"],
  );
  assert.deepEqual(
    [...new Set(entriesExample.map((entry) => entry.frequency_bucket))].sort(),
    ["head", "tail", "torso"],
  );

  for (const entry of entriesExample) {
    assert.equal(entry.query_hash, queryHash(entry.query_text));
    assert.equal(entry.query_set_id, metadataExample.id);
    assert.ok(entry.external_query_id.length > 0);
  }

  assert.equal(
    new Set(entriesExample.map((entry) => entry.external_query_id)).size,
    entriesExample.length,
  );
});

test("entry query_set_id must equal metadata id when present", () => {
  const entries = clone(entriesExample);
  entries[0].query_set_id = "query_set_other_v1";

  assert.match(
    errorsOf(validateQuerySet(metadataExample, entries)),
    /\$\.entries\[0\]\.query_set_id: must equal \$\.id/,
  );
});

test("external_query_id must be non-empty when present", () => {
  const valid = clone(entriesExample);
  valid[0].external_query_id = "legacy_analytics_query_42";
  assert.deepEqual(validateQuerySet(metadataExample, valid), { ok: true });

  const empty = clone(entriesExample);
  empty[0].external_query_id = "";

  assert.match(
    errorsOf(validateQuerySet(metadataExample, empty)),
    /\$\.entries\[0\]\.external_query_id: expected at least 1 character\(s\)/,
  );
});

test("query_count mismatch fails", () => {
  const metadata = clone(metadataExample);
  metadata.query_count = 7;

  assert.match(
    errorsOf(validateQuerySet(metadata, entriesExample)),
    /\$\.query_count: expected 6, got 7/,
  );
});

test("duplicate query_hash fails", () => {
  const entries = clone(entriesExample);
  entries[1] = clone(entries[0]);

  assert.match(
    errorsOf(validateQuerySet(metadataExample, entries)),
    /\$\.entries\[1\]\.query_hash: duplicate query hash "bcefded7/,
  );
});

test("query_text with wrong hash fails", () => {
  const entries = clone(entriesExample);
  entries[0].query_hash = "0".repeat(64);

  assert.match(
    errorsOf(validateQuerySet(metadataExample, entries)),
    /\$\.entries\[0\]\.query_hash: does not match query_text/,
  );
});

test("query_type is rejected as a non-canonical entry field", () => {
  const entries = clone(entriesExample);
  entries[0].query_type = "head";

  assert.match(
    errorsOf(validateQuerySet(metadataExample, entries)),
    /\$\.entries\[0\]\.query_type: unexpected property/,
  );
});

test("intent_types with six values fails", () => {
  const entries = clone(entriesExample);
  entries[0].intent_types = [
    "target_finding",
    "exploration",
    "comparison",
    "navigation",
    "local",
    "unknown",
  ];

  assert.match(
    errorsOf(validateQuerySet(metadataExample, entries)),
    /\$\.entries\[0\]\.intent_types: expected at most 5 item\(s\)/,
  );
});

test("frozen status without frozen_at fails", () => {
  const metadata = clone(metadataExample);
  delete metadata.frozen_at;

  assert.match(
    errorsOf(validateQuerySet(metadata, entriesExample)),
    /\$\.frozen_at: required when \$\.status is "frozen"/,
  );
});

test("random holdout without seed fails", () => {
  const metadata = clone(metadataExample);
  delete metadata.holdout.seed;

  assert.match(
    errorsOf(validateQuerySet(metadata, entriesExample)),
    /\$\.holdout\.seed: required when \$\.holdout\.mode is "random"/,
  );
});

test("holdout waiver with a non-none mode fails", () => {
  const metadata = clone(metadataExample);
  metadata.holdout.waived = true;

  assert.match(
    errorsOf(validateQuerySet(metadata, entriesExample)),
    /\$\.holdout\.waived: only allowed when \$\.holdout\.mode is "none"/,
  );
});

test("long_tail holdout requires a positive size", () => {
  const missingSize = clone(metadataExample);
  missingSize.holdout = { mode: "long_tail" };

  assert.match(
    errorsOf(validateQuerySet(missingSize, entriesExample)),
    /\$\.holdout\.size: must be greater than 0 when \$\.holdout\.mode is "long_tail"/,
  );

  const zeroSize = clone(metadataExample);
  zeroSize.holdout = { mode: "long_tail", size: 0 };

  assert.match(
    errorsOf(validateQuerySet(zeroSize, entriesExample)),
    /\$\.holdout\.size: must be greater than 0 when \$\.holdout\.mode is "long_tail"/,
  );
});

test("random holdout with size 0 fails", () => {
  const metadata = clone(metadataExample);
  metadata.holdout.size = 0;

  assert.match(
    errorsOf(validateQuerySet(metadata, entriesExample)),
    /\$\.holdout\.size: must be greater than 0 when \$\.holdout\.mode is "random"/,
  );
});
