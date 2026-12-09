import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateDimension, validateTaxonomy } from "./dimension-taxonomy.mjs";

function readJson(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
}

const dimensionExample = readJson("./examples/dimension.json");
const categoryExample = readJson("./examples/taxonomy-category.json");
const intentExample = readJson("./examples/taxonomy-intent.json");
const frequencyExample = readJson("./examples/taxonomy-frequency.json");

function clone(value) {
  return structuredClone(value);
}

function categoryTaxonomy(nodes) {
  return {
    version: 1,
    id: "category_test",
    kind: "category",
    taxonomy_version: 1,
    status: "draft",
    source: "test fixture",
    definition: { nodes },
  };
}

function intentTaxonomy(codes) {
  return {
    version: 1,
    id: "intent_test",
    kind: "intent",
    taxonomy_version: 1,
    status: "draft",
    source: "test fixture",
    definition: { codes },
  };
}

function frequencyTaxonomy(buckets) {
  return {
    version: 1,
    id: "frequency_test",
    kind: "frequency",
    taxonomy_version: 1,
    status: "draft",
    source: "test fixture",
    definition: { buckets },
  };
}

function errorsOf(result) {
  assert.equal(result.ok, false);
  assert.equal(Array.isArray(result.errors), true);
  return result.errors.join("\n");
}

test("valid dimension example passes", () => {
  assert.deepEqual(validateDimension(dimensionExample), { ok: true });
});

test("dimension key Bad-Key fails the key pattern", () => {
  const value = clone(dimensionExample);
  value.key = "Bad-Key";

  assert.match(
    errorsOf(validateDimension(value)),
    /\$\.key: expected to match pattern \^\[a-z\]\[a-z0-9_\]\{1,63\}\$/,
  );
});

test("dimension rejects unknown keys and malformed taxonomy_ref", () => {
  const extra = clone(dimensionExample);
  extra.surprise = true;
  assert.match(
    errorsOf(validateDimension(extra)),
    /\$\.surprise: unexpected property/,
  );

  const badRef = clone(dimensionExample);
  badRef.taxonomy_ref.version = 0;
  assert.match(
    errorsOf(validateDimension(badRef)),
    /\$\.taxonomy_ref\.version: expected at least 1/,
  );
});

test("dimension taxonomy_ref resolves to a taxonomy of the matching kind", () => {
  assert.equal(dimensionExample.kind, "numeric_bucket");
  assert.ok(dimensionExample.taxonomy_ref);

  const taxonomy = [categoryExample, intentExample, frequencyExample].find(
    (candidate) => candidate.id === dimensionExample.taxonomy_ref.id,
  );
  assert.ok(taxonomy, `missing taxonomy example ${dimensionExample.taxonomy_ref.id}`);
  assert.equal(taxonomy.kind, "frequency");
  assert.equal(taxonomy.taxonomy_version, dimensionExample.taxonomy_ref.version);
});

test("all taxonomy examples validate with contract and taxonomy version 1", () => {
  for (const [name, value] of [
    ["category", categoryExample],
    ["intent", intentExample],
    ["frequency", frequencyExample],
  ]) {
    assert.equal(value.version, 1, name);
    assert.equal(value.taxonomy_version, 1, name);
    assert.deepEqual(validateTaxonomy(value), { ok: true }, name);
  }
});

test("intent taxonomy reserves a unique unknown sentinel code", () => {
  const unknownCodes = intentExample.definition.codes.filter(
    (entry) => entry.code === "unknown",
  );

  assert.equal(unknownCodes.length, 1);
  assert.equal(unknownCodes[0].label, "Unknown");
  assert.match(unknownCodes[0].description, /reserved sentinel/i);
  assert.deepEqual(validateTaxonomy(intentExample), { ok: true });
});

test("taxonomy_version is independent of the contract version", () => {
  const revised = clone(frequencyExample);
  revised.taxonomy_version = 2;
  assert.deepEqual(validateTaxonomy(revised), { ok: true });

  const wrongContractVersion = clone(frequencyExample);
  wrongContractVersion.version = 2;
  assert.match(
    errorsOf(validateTaxonomy(wrongContractVersion)),
    /\$\.version: expected 1/,
  );
});

test("taxonomy definition property must match kind", () => {
  const categoryWithCodes = clone(categoryExample);
  categoryWithCodes.definition.codes = clone(intentExample.definition.codes);
  assert.match(
    errorsOf(validateTaxonomy(categoryWithCodes)),
    /\$\.definition\.codes: unexpected property for kind "category"/,
  );

  const intentWithoutCodes = clone(intentExample);
  intentWithoutCodes.definition.nodes = clone(categoryExample.definition.nodes);
  delete intentWithoutCodes.definition.codes;
  const errors = errorsOf(validateTaxonomy(intentWithoutCodes));
  assert.match(
    errors,
    /\$\.definition\.nodes: unexpected property for kind "intent"/,
  );
  assert.match(
    errors,
    /\$\.definition\.codes: required for kind "intent"/,
  );
});

test("category taxonomy with duplicate node id fails", () => {
  const value = categoryTaxonomy([
    { id: "root", label: "Root", level: 0 },
    { id: "child", parent_id: "root", label: "Child", level: 1 },
    { id: "child", parent_id: "root", label: "Child again", level: 1 },
  ]);

  assert.match(
    errorsOf(validateTaxonomy(value)),
    /\$\.definition\.nodes\[2\]\.id: duplicate node id "child"/,
  );
});

test("category taxonomy with missing parent fails", () => {
  const value = categoryTaxonomy([
    { id: "root", label: "Root", level: 0 },
    { id: "child", parent_id: "ghost", label: "Child", level: 1 },
  ]);

  assert.match(
    errorsOf(validateTaxonomy(value)),
    /\$\.definition\.nodes\[1\]\.parent_id: unknown parent id "ghost"/,
  );
});

test("category taxonomy with a cycle fails", () => {
  const value = categoryTaxonomy([
    { id: "root", label: "Root", level: 0 },
    { id: "a", parent_id: "b", label: "A", level: 1 },
    { id: "b", parent_id: "a", label: "B", level: 1 },
  ]);

  assert.match(
    errorsOf(validateTaxonomy(value)),
    /\$\.definition\.nodes\[1\]\.parent_id: cycle detected \(a -> b -> a\)/,
  );
});

test("category taxonomy with two roots fails", () => {
  const value = categoryTaxonomy([
    { id: "root_a", label: "Root A", level: 0 },
    { id: "root_b", label: "Root B", level: 0 },
  ]);

  const errors = errorsOf(validateTaxonomy(value));
  assert.match(errors, /expected exactly one root/);
  assert.match(errors, /root_a/);
  assert.match(errors, /root_b/);
});

test("category taxonomy requires at least one node", () => {
  assert.match(
    errorsOf(validateTaxonomy(categoryTaxonomy([]))),
    /\$\.definition\.nodes: expected at least 1 node/,
  );
});

test("category levels must be root 0 and child parent level + 1", () => {
  const badChild = categoryTaxonomy([
    { id: "root", label: "Root", level: 0 },
    { id: "child", parent_id: "root", label: "Child", level: 2 },
  ]);
  assert.match(
    errorsOf(validateTaxonomy(badChild)),
    /\$\.definition\.nodes\[1\]\.level: expected 1 \(parent "root" has level 0\), got 2/,
  );

  const badRoot = categoryTaxonomy([{ id: "root", label: "Root", level: 1 }]);
  assert.match(
    errorsOf(validateTaxonomy(badRoot)),
    /\$\.definition\.nodes\[0\]\.level: root "root" must have level 0/,
  );
});

test("intent taxonomy with duplicate code fails", () => {
  const value = clone(intentExample);
  value.definition.codes[1].code = value.definition.codes[0].code;

  assert.match(
    errorsOf(validateTaxonomy(value)),
    /\$\.definition\.codes\[1\]\.code: duplicate intent code "target_finding"/,
  );
});

test("intent taxonomy requires non-empty codes and labels", () => {
  assert.match(
    errorsOf(validateTaxonomy(intentTaxonomy([]))),
    /\$\.definition\.codes: expected at least 1 code/,
  );

  const blankLabel = clone(intentExample);
  blankLabel.definition.codes[0].label = "";
  assert.match(
    errorsOf(validateTaxonomy(blankLabel)),
    /\$\.definition\.codes\[0\]\.label: expected at least 1 character/,
  );
});

test("frequency buckets reject gaps and overlaps and accept full coverage", () => {
  const gap = frequencyTaxonomy([
    { bucket: "head", min_share: 0, max_share: 0.05 },
    { bucket: "torso", min_share: 0.05, max_share: 0.3 },
    { bucket: "tail", min_share: 0.31, max_share: 1 },
  ]);
  assert.match(
    errorsOf(validateTaxonomy(gap)),
    /coverage gap between 0\.3 and 0\.31/,
  );

  const overlap = frequencyTaxonomy([
    { bucket: "head", min_share: 0, max_share: 0.05 },
    { bucket: "torso", min_share: 0.05, max_share: 0.3 },
    { bucket: "tail", min_share: 0.29, max_share: 1 },
  ]);
  assert.match(
    errorsOf(validateTaxonomy(overlap)),
    /coverage overlap between 0\.3 and 0\.29/,
  );

  assert.deepEqual(validateTaxonomy(frequencyExample), { ok: true });
});

test("frequency taxonomy rejects duplicate, unknown, and inverted buckets", () => {
  const duplicate = frequencyTaxonomy([
    { bucket: "head", min_share: 0, max_share: 0.5 },
    { bucket: "head", min_share: 0.5, max_share: 1 },
  ]);
  assert.match(
    errorsOf(validateTaxonomy(duplicate)),
    /\$\.definition\.buckets\[1\]\.bucket: duplicate bucket "head"/,
  );

  const unknown = frequencyTaxonomy([
    { bucket: "head", min_share: 0, max_share: 0.05 },
    { bucket: "torso", min_share: 0.05, max_share: 0.3 },
    { bucket: "unknown", min_share: 0.3, max_share: 1 },
  ]);
  assert.match(
    errorsOf(validateTaxonomy(unknown)),
    /\$\.definition\.buckets\[2\]\.bucket: expected one of "head", "torso", "tail"/,
  );

  const inverted = frequencyTaxonomy([
    { bucket: "head", min_share: 0.5, max_share: 0.5 },
    { bucket: "tail", min_share: 0.5, max_share: 1 },
  ]);
  assert.match(
    errorsOf(validateTaxonomy(inverted)),
    /expected min_share < max_share/,
  );
});

test("taxonomy requires a definition", () => {
  const value = clone(categoryExample);
  delete value.definition;

  assert.match(
    errorsOf(validateTaxonomy(value)),
    /\$\.definition: required property missing/,
  );
});
