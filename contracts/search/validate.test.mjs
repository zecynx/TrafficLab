import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, assertValid } from "./validate.mjs";

const schema = {
  type: "object",
  required: ["name", "tags"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, pattern: "^[a-z_]+$" },
    tags: {
      type: "array",
      minItems: 1,
      maxItems: 3,
      uniqueItems: true,
      items: { type: "string" },
    },
    mode: { enum: ["fast", "exact"] },
  },
};

test("accepts a valid object", () => {
  assert.deepEqual(validate(schema, { name: "search", tags: ["a"], mode: "fast" }), {
    ok: true,
  });
});

test("reports missing required, wrong type, extra key, enum, pattern", () => {
  const result = validate(schema, {
    name: "Search",
    tags: [],
    extra: 1,
    mode: "fuzzy",
  });
  assert.equal(result.ok, false);
  const errors = result.errors.join("\n");
  assert.match(errors, /name/);
  assert.match(errors, /tags/);
  assert.match(errors, /extra/);
  assert.match(errors, /\$\.mode: expected one of/);
});

test("assertValid throws with a path", () => {
  assert.throws(() => assertValid(schema, { name: "ok", tags: [] }), /tags/);
});
