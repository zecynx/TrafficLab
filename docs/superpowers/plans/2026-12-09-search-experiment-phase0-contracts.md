# TrafficLab Search Experiment Phase 0 — Contracts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lock the runtime-agnostic contracts for TrafficLab's search experiment program — query identity, request context, dimensions/taxonomy, query sets, analysis plans, and QJ relevance — with executable conformance tests, so Phase 1+ can implement them after M9 without re-deciding semantics.

**Architecture:** Pure ESM + JSON Schema + Node's built-in test runner under `contracts/search/`; no runtime, worker, web, SDK, or MCP changes. A small validator checks the JSON Schema subset; semantic validators pin cross-field invariants that JSON Schema cannot express. Phase 1 ports the reference query-identity implementation into `packages/core` and reuses these vectors as conformance tests.

**Tech Stack:** Node 22.12+, ESM, `node:test`, `node:assert/strict`, `node:crypto`, JSON Schema (subset), pnpm root scripts, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-08-search-experiment-analysis-design.md`

## Program Sequence

This is Phase 0 of the program. It deliberately ships no production runtime code.

- **Phase 0 (this plan):** contracts, schemas, vectors, compatibility docs.
- **M9 (separate existing plan):** `docs/superpowers/plans/2026-12-08-m9-core-server-decoupling.md`; prerequisite for Phase 1+.
- **Phase 1 plan (write after M9):** dimensional measurement in `packages/core`.
- **Phase 2 plan (write after Phase 1):** search pack + QJ bridge.
- **Phase 3 plan:** statistics.
- **Phase 4 plan:** decision/governance.
- **Phase 5:** optional advanced search experiments.

Each later plan gets its own file once its runtime baseline exists.

## Global Constraints

- Phase 0 only: do **not** modify `packages/worker`, `packages/web`, `packages/sdk`, or `packages/mcp` production code.
- Do **not** add runtime dependencies. Contract tests use Node built-ins only.
- Node floor: `>=22.12` (matches root `engines`).
- Query identity is pinned: `NFKC` → `trim` → collapse consecutive whitespace to one space → lowercase → SHA-256 hex.
- `frequency_bucket` is head/torso/tail/unknown. `query_type` is **not** a canonical field; it is the legacy CSV name for the frequency bucket. `intent_types` is a separate, optional, multi-label field.
- QJ relevance is **offline paired replay** over the same frozen query set. Partial variant coverage forces `insufficient_data`; never present a partial set as paired.
- All contract artifacts carry `version: 1`; breaking changes create version 2 and new vectors.
- Contract tests run with `pnpm test:contracts` and in CI.
- Each task commits only the files listed for that task.
- Do not edit the M9 plan or the approved design doc.

---

## File Structure

```
contracts/search/
  README.md
  query-identity.md
  query-identity.mjs
  query-identity-vectors.json
  query-identity.test.mjs
  validate.mjs
  validate.test.mjs
  context-envelope.mjs
  context-envelope.test.mjs
  dimension-taxonomy.mjs
  dimension-taxonomy.test.mjs
  query-set.mjs
  query-set.test.mjs
  analysis-plan.mjs
  analysis-plan.test.mjs
  qj-relevance.mjs
  qj-relevance.test.mjs
  api-examples.md
  migration-compatibility.md
  docs.test.mjs
  schemas/
    context-envelope.schema.json
    dimension.schema.json
    taxonomy.schema.json
    query-set.schema.json
    query-set-entry.schema.json
    analysis-plan.schema.json
    qj-relevance.schema.json
  examples/
    context-envelope.json
    dimension.json
    taxonomy-category.json
    taxonomy-intent.json
    taxonomy-frequency.json
    query-set.json
    query-set-entries.json
    analysis-plan.json
    qj-relevance.json
```

---

## Review Focus

1. **Query normalization drift** — full-width characters, ideographic spaces, repeated whitespace, case, and empty queries must normalize identically across TL, SDK, search service, and QJ. Pinned by Task 1's vectors.
2. **`query_type` vs intent confusion** — legacy CSV `query_type` (head/torso/tail) must not leak into `intent_types`. Pinned by Task 5's schema/validator and Task 8's migration doc.
3. **Partial QJ coverage presented as paired** — if either variant judges fewer queries than the frozen set, the verdict must be `insufficient_data`. Pinned by Task 7's tests.
4. **Confirmatory overreach** — more than five confirmatory slices, primary metric duplicated as guardrail, unapproved plan, or missing holdout waiver must fail. Pinned by Task 6.
5. **Legacy compatibility** — old CSV without `intent_type`, old experiments without analysis plan, and old QJ rounds without query-set metadata must be explainable. Pinned by Task 8's docs test and examples.

---

### Task 1: Contract workspace, query identity, root script, CI

**Files:**
- Create: `contracts/search/query-identity.mjs`
- Create: `contracts/search/query-identity.md`
- Create: `contracts/search/query-identity-vectors.json`
- Create: `contracts/search/query-identity.test.mjs`
- Modify: `package.json` (add `test:contracts` script)
- Modify: `.github/workflows/ci.yml` (add contract test step after install)

**Interfaces:**
- Produces:
  - `normalizeQuery(value: string): string`
  - `queryHash(value: string): string` — 64-char lowercase SHA-256 hex
  - `QUERY_IDENTITY_VERSION = 1`
  - vector shape: `{ input: string, normalized: string, sha256: string }`
- Later tasks import `queryHash`/`normalizeQuery` from `./query-identity.mjs`.

- [ ] **Step 1: Write the failing test**

Create `contracts/search/query-identity.test.mjs`:

```js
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test contracts/search/query-identity.test.mjs`
Expected: FAIL with `Cannot find module .../query-identity.mjs`.

- [ ] **Step 3: Implement query identity**

Create `query-identity.mjs`:

```js
import { createHash } from "node:crypto";

export const QUERY_IDENTITY_VERSION = 1;

export function normalizeQuery(value) {
  if (typeof value !== "string") throw new TypeError("query must be a string");
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function queryHash(value) {
  return createHash("sha256").update(normalizeQuery(value), "utf8").digest("hex");
}
```

Create `query-identity-vectors.json` with exactly these eight vectors:

```json
[
  { "input": "  Nike  Air   Max 90  ", "normalized": "nike air max 90", "sha256": "dcaa28f52210eaccad1450824d4c764793d0bbe23558859a55ce9cb324cb8b51" },
  { "input": "ＡＢＣ　１２３", "normalized": "abc 123", "sha256": "58384e9216293c79c817a333c0098482f2d59f826cac1e3dae7a8b904c1ea3a4" },
  { "input": "Café", "normalized": "café", "sha256": "850f7dc43910ff890f8879c0ed26fe697c93a067ad93a7d50f466a7028a9bf4e" },
  { "input": "Straße", "normalized": "straße", "sha256": "787f4770613d3824cbc89b6d5da90a123e41b07b90b45ea3738c216b14616140" },
  { "input": "iPhone 15", "normalized": "iphone 15", "sha256": "72954355f77c68b8a94b2b2f7994a2c6d34f0bcaea1cfa5d76169f9ca842dcac" },
  { "input": "蓝牙耳机", "normalized": "蓝牙耳机", "sha256": "3817285cdea2134fcb8a679e1fad16a69a622ec53e2e9b1e35fd578eecba2c5c" },
  { "input": "", "normalized": "", "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
  { "input": "   ", "normalized": "", "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" }
]
```

Create `query-identity.md` documenting the algorithm, versioning, `external_query_id`, and the rule that normalization changes require a version bump and new vectors.

Modify root `package.json` scripts:

```json
"test:contracts": "node --test contracts/search/*.test.mjs"
```

Modify `.github/workflows/ci.yml` after `pnpm install --frozen-lockfile`:

```yaml
      - run: pnpm test:contracts
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test:contracts`
Expected: PASS for the query-identity tests (other test files do not exist yet; the glob only sees this one).

- [ ] **Step 5: Commit**

```bash
git add contracts/search/query-identity.mjs contracts/search/query-identity.md contracts/search/query-identity-vectors.json contracts/search/query-identity.test.mjs package.json .github/workflows/ci.yml
git commit -m "feat(contracts): pin search query identity vectors"
```

---

### Task 2: Minimal JSON Schema validator

**Files:**
- Create: `contracts/search/validate.mjs`
- Create: `contracts/search/validate.test.mjs`

**Interfaces:**
- Produces:
  - `validate(schema: object, value: unknown, path?: string): { ok: true } | { ok: false, errors: string[] }`
  - `assertValid(schema: object, value: unknown): void`
- Supported keywords: `type` (including `integer`), `const`, `enum`, `required`, `properties`, `additionalProperties`, `pattern`, `minLength`, `maxLength`, `minItems`, `maxItems`, `items`, `minimum`, `maximum`, `uniqueItems`.
- Unsupported keywords are ignored; schemas must stay within this subset.

- [ ] **Step 1: Write the failing test**

Create `validate.test.mjs` with tests:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, assertValid } from "./validate.mjs";

const schema = {
  type: "object",
  required: ["name", "tags"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, pattern: "^[a-z_]+$" },
    tags: { type: "array", minItems: 1, maxItems: 3, uniqueItems: true, items: { type: "string" } },
  },
};

test("accepts a valid object", () => {
  assert.deepEqual(validate(schema, { name: "search", tags: ["a"] }), { ok: true });
});

test("reports missing required, wrong type, extra key, enum, pattern", () => {
  const result = validate(schema, { name: "Search", tags: [], extra: 1 });
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /name/);
  assert.match(result.errors.join("\n"), /tags/);
  assert.match(result.errors.join("\n"), /extra/);
});

test("assertValid throws with a path", () => {
  assert.throws(() => assertValid(schema, { name: "ok", tags: [] }), /tags/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test contracts/search/validate.test.mjs`
Expected: FAIL with `Cannot find module .../validate.mjs`.

- [ ] **Step 3: Implement validator**

Implement recursive validation. Every error string must include the JSON path, e.g. `$.tags: expected at least 1 item`. Handle arrays with `items`; objects with `properties`, `required`, `additionalProperties`; primitives with `type`, `enum`, `const`, `pattern`, length/range; arrays with `uniqueItems` via canonical JSON string comparison.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test contracts/search/validate.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add contracts/search/validate.mjs contracts/search/validate.test.mjs
git commit -m "feat(contracts): add minimal JSON Schema validator"
```

---

### Task 3: Request context envelope

**Files:**
- Create: `contracts/search/schemas/context-envelope.schema.json`
- Create: `contracts/search/examples/context-envelope.json`
- Create: `contracts/search/context-envelope.mjs`
- Create: `contracts/search/context-envelope.test.mjs`

**Interfaces:**
- Produces:
  - `validateContext(value: unknown): { ok: true } | { ok: false; errors: string[] }`
  - `assertValidContext(value: unknown): void`
- Consumes: `validate`/`assertValid` from `./validate.mjs`; `queryHash` from `./query-identity.mjs`.

**Schema fields (all optional unless marked required):**

- `version` — required, const `1`
- `request_id` — required, string min 1
- `unit_id` — required, string min 1
- `unit_type` — required, enum `user|session|query|request`
- `query` — optional string (redacted/plain; if present must hash to `query_hash`)
- `query_hash` — optional, pattern `^[a-f0-9]{64}$`; required when `query` is present, `unit_type` is `query`, or `query_set_id` is present
- `query_set_id` — optional string
- `category_id` — optional string
- `intent_types` — optional array of strings, max 5, unique
- `intent_confidence` — optional number 0–1
- `frequency_bucket` — optional enum `head|torso|tail|unknown`
- `branded` — optional boolean
- `device` — optional enum `desktop|mobile|tablet|unknown`
- `market` — optional string
- `locale` — optional string
- `app_version` — optional string
- `experiment_id` — optional string
- `layer_id` — optional string
- `variant_key` — optional string
- `config_version` — optional integer ≥ 0
- `eligible` — optional boolean
- `assigned` — optional boolean
- `triggered` — optional boolean
- `exposed` — optional boolean
- `ts` — required integer > 0
- `additionalProperties: false`

**Semantic checks:**

- `assigned === true` requires `eligible === true`, `experiment_id`, `variant_key`.
- `triggered === true` requires `assigned === true`.
- `unit_type === "query"` requires `query_hash`.
- `query_set_id` present requires `query_hash`.
- If `query` is present, `queryHash(query) === query_hash`, else error.
- A category-browse context (`unit_type: "request"`, `category_id` present, no `query`) is valid without `query_hash`.
- `intent_types` and `frequency_bucket` are independent; `frequency_bucket` may be `head` while `intent_types` is `["exploration"]`.

- [ ] **Step 1: Write the failing test**

Test cases:
1. Valid example passes.
2. `assigned: true` without `experiment_id` fails with path `$.experiment_id`.
3. `triggered: true` without `assigned` fails.
4. `unit_type: "query"` without `query_hash` fails.
5. `query: "Nike Air"` with a wrong hash fails.
6. `intent_types: ["a", "a"]` fails `uniqueItems`.
7. Unknown top-level key fails `additionalProperties`.
8. `frequency_bucket: "head"` with `intent_types: ["exploration"]` passes.
9. Category-browse context (`unit_type: "request"`, `category_id`, no query) passes without `query_hash`.
10. `query_set_id` without `query_hash` fails.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test contracts/search/context-envelope.test.mjs`
Expected: FAIL with `Cannot find module .../context-envelope.mjs`.

- [ ] **Step 3: Implement schema + semantic validator**

Create the JSON Schema, a valid example (query `"蓝牙耳机"`, `query_hash` from Task 1 vector, `category_id: "digital"`, `intent_types: ["target_finding"]`, `frequency_bucket: "head"`, `unit_type: "query"`, `eligible/assigned/triggered` all true, `variant_key: "treatment"`), and `context-envelope.mjs`:

```js
import { validate } from "./validate.mjs";
import { queryHash } from "./query-identity.mjs";

export function validateContext(value) { /* schema + semantic checks */ }
export function assertValidContext(value) { /* throws joined errors */ }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test contracts/search/context-envelope.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add contracts/search/schemas/context-envelope.schema.json contracts/search/examples/context-envelope.json contracts/search/context-envelope.mjs contracts/search/context-envelope.test.mjs
git commit -m "feat(contracts): define request context envelope"
```

---

### Task 4: Dimension and taxonomy contracts

**Files:**
- Create: `contracts/search/schemas/dimension.schema.json`
- Create: `contracts/search/schemas/taxonomy.schema.json`
- Create: `contracts/search/examples/dimension.json`
- Create: `contracts/search/examples/taxonomy-category.json`
- Create: `contracts/search/examples/taxonomy-intent.json`
- Create: `contracts/search/examples/taxonomy-frequency.json`
- Create: `contracts/search/dimension-taxonomy.mjs`
- Create: `contracts/search/dimension-taxonomy.test.mjs`

**Interfaces:**
- Produces:
  - `validateDimension(value): ValidationResult`
  - `validateTaxonomy(value): ValidationResult`
- Consumes: `validate`/`assertValid`.

**Dimension schema fields:**

- `version` const 1
- `key` pattern `^[a-z][a-z0-9_]{1,63}$`
- `label` string min 1
- `kind` enum `categorical|numeric_bucket|boolean|time_bucket`
- `source` enum `event_prop|request_context|unit_attribute|derived`
- `cardinality` enum `low|medium|high`
- `status` enum `active|deprecated`
- `taxonomy_ref` optional `{ id: string, version: integer >= 1 }`
- `description` optional string
- `additionalProperties: false`

**Taxonomy schema fields:**

- `version` const 1
- `id` string min 1
- `kind` enum `category|intent|frequency`
- `taxonomy_version` integer >= 1
- `status` enum `draft|frozen|deprecated`
- `source` string min 1
- `definition` object:
  - category: `nodes` array of `{ id, parent_id?, label, level }`
  - intent: `codes` array of `{ code, label, description? }`
  - frequency: `buckets` array of `{ bucket, min_share, max_share }`
- `additionalProperties: false`

**Naming:** the design doc's `Taxonomy.version` is carried as `taxonomy_version` in the payload; `version` is the contract version. Do not conflate the two.

**Semantic checks:**

- Category: node ids unique; every `parent_id` exists; exactly one root (`parent_id` absent); no cycles; `level` is root 0 and child = parent level + 1.
- Intent: codes unique and non-empty.
- Frequency: buckets unique; `bucket` enum is `head|torso|tail`; `0 <= min_share < max_share <= 1`; sorted coverage of `[0, 1]` with no gaps/overlaps. `unknown` is not a numeric bucket entry; it is represented by omission / the `unknown` value on `frequency_bucket` in context and query-set entries. Document this.
- Dimension with `taxonomy_ref` must reference a taxonomy of the matching kind (checked by tests, not runtime).

- [ ] **Step 1: Write the failing test**

Test cases:
1. Valid dimension example passes.
2. Dimension key `Bad-Key` fails pattern.
3. Category taxonomy with duplicate node id fails.
4. Category taxonomy with missing parent fails.
5. Category taxonomy with a cycle fails.
6. Category taxonomy with two roots fails.
7. Intent taxonomy with duplicate code fails.
8. Frequency buckets with a gap fail; with overlap fail; covering `[0,1]` passes.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test contracts/search/dimension-taxonomy.test.mjs`
Expected: FAIL with `Cannot find module .../dimension-taxonomy.mjs`.

- [ ] **Step 3: Implement schemas + semantic validators**

Create the schemas, examples (each taxonomy has `taxonomy_version: 1`), and `dimension-taxonomy.mjs` with `validateDimension`/`validateTaxonomy`. Implement cycle detection via three-color DFS or repeated parent walking with a visited set.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test contracts/search/dimension-taxonomy.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add contracts/search/schemas/dimension.schema.json contracts/search/schemas/taxonomy.schema.json contracts/search/examples/dimension.json contracts/search/examples/taxonomy-category.json contracts/search/examples/taxonomy-intent.json contracts/search/examples/taxonomy-frequency.json contracts/search/dimension-taxonomy.mjs contracts/search/dimension-taxonomy.test.mjs
git commit -m "feat(contracts): define dimensions and taxonomies"
```

---

### Task 5: Query set contract

**Files:**
- Create: `contracts/search/schemas/query-set.schema.json`
- Create: `contracts/search/schemas/query-set-entry.schema.json`
- Create: `contracts/search/examples/query-set.json`
- Create: `contracts/search/examples/query-set-entries.json`
- Create: `contracts/search/query-set.mjs`
- Create: `contracts/search/query-set.test.mjs`

**Interfaces:**
- Produces:
  - `validateQuerySet(metadata: unknown, entries: unknown): ValidationResult`
- Consumes: `validate`/`assertValid`; `queryHash` from `./query-identity.mjs`.

**QuerySet metadata fields:**

- `version` const 1
- `id` string min 1
- `name` string min 1
- `source` enum `manual|qj|import`
- `status` enum `draft|frozen|archived`
- `query_set_version` integer >= 1
- `query_count` integer >= 0
- `taxonomy_versions` object with optional integer fields `category`, `intent`, `frequency`
- `holdout` object: `mode` enum `none|random|long_tail`; optional `size` number 0–1; optional `seed` string; `waived` optional boolean
- `frozen_at` optional ISO date-time string
- `created_by` optional string
- `additionalProperties: false`

**Naming:** the design doc's `QuerySet.version` is carried as `query_set_version` in the payload; `version` is the contract version. Do not conflate the two.

**QuerySetEntry fields:**

- `version` const 1
- `query_hash` pattern `^[a-f0-9]{64}$`
- `query_text` optional string
- `category_id` optional string
- `intent_types` optional array of unique strings, max 5
- `intent_confidence` optional number 0–1
- `frequency_bucket` optional enum `head|torso|tail|unknown`
- `branded` optional boolean
- `weight` optional number >= 0
- `attributes` optional object
- `additionalProperties: false` — this deliberately rejects `query_type`; legacy CSV mapping is documented in Task 8.

**Semantic checks:**

- `query_count === entries.length`.
- `query_hash` unique across entries.
- If `query_text` is present, `queryHash(query_text) === query_hash`.
- `intent_types` unique and ≤ 5.
- `frequency_bucket` is not `intent`.
- `status === "frozen"` requires `frozen_at`.
- `holdout.mode === "random"` requires `seed` and `size > 0`.
- `holdout.mode === "long_tail"` requires `size > 0`.
- `holdout.waived === true` is allowed only when `mode === "none"`.

- [ ] **Step 1: Write the failing test**

Test cases:
1. Valid metadata + entries pass.
2. `query_count` mismatch fails.
3. Duplicate `query_hash` fails.
4. `query_text` with wrong hash fails.
5. `query_type: "head"` in an entry fails `additionalProperties` (proves the legacy field is not canonical).
6. `intent_types` with six values fails.
7. `status: "frozen"` without `frozen_at` fails.
8. `holdout.mode: "random"` without `seed` fails.
9. `holdout.waived: true` with `mode: "random"` fails.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test contracts/search/query-set.test.mjs`
Expected: FAIL with `Cannot find module .../query-set.mjs`.

- [ ] **Step 3: Implement schemas + semantic validator**

Create the schemas, examples (metadata `query_set_version: 1` with random 10% holdout; six entries with categories digital/apparel, intents target_finding/exploration, frequency head/torso/tail), and `query-set.mjs`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test contracts/search/query-set.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add contracts/search/schemas/query-set.schema.json contracts/search/schemas/query-set-entry.schema.json contracts/search/examples/query-set.json contracts/search/examples/query-set-entries.json contracts/search/query-set.mjs contracts/search/query-set.test.mjs
git commit -m "feat(contracts): define frozen query sets"
```

---

### Task 6: Analysis plan contract

**Files:**
- Create: `contracts/search/schemas/analysis-plan.schema.json`
- Create: `contracts/search/examples/analysis-plan.json`
- Create: `contracts/search/analysis-plan.mjs`
- Create: `contracts/search/analysis-plan.test.mjs`

**Interfaces:**
- Produces:
  - `validateAnalysisPlan(value: unknown): ValidationResult`
- Consumes: `validate`/`assertValid`.

**Schema fields:**

- `version` const 1
- `analysis_plan_version` integer >= 1
- `experiment_id` optional string
- `status` enum `draft|approved|amended`
- `primary_metric_id` string min 1
- `guardrail_metric_ids` array of unique strings, max 10
- `secondary_metric_ids` array of unique strings, max 20
- `analysis_unit` enum `user|session|query|request`
- `confirmatory_slices` array max 5 of `{ dimension: string, values?: string[] }`
- `exploratory_slices` array max 50 of the same shape
- `alpha` number > 0 and < 1
- `power` number > 0 and < 1
- `mde` number > 0
- `sample_size` integer > 0
- `duration_days` integer > 0
- `stopping_rule` enum `fixed|group_sequential|always_valid`
- `multiple_testing` enum `holm|bonferroni|bh|none`
- `weighting` enum `impression|query|unit`
- `triggered_analysis` enum `none|both|triggered_only`
- `holdout` object `{ mode: none|random|long_tail, waived?: boolean }`
- `qj_relevance_plan` optional object:
  - `query_set_id` string
  - `mode` enum `diagnostic|guardrail`
  - `metrics` array containing `ndcg@10` and optional `by_category|by_intent|by_frequency`
  - `threshold` optional number < 0
  - `min_coverage` optional number 0–1
- `approved_by` optional string
- `approved_at` optional ISO date-time string
- `change_reason` optional string
- `additionalProperties: false`

**Naming:** the design doc's `ExperimentAnalysisPlan.version` is carried as `analysis_plan_version` in the payload; `version` is the contract version. Do not conflate the two.

**Semantic checks:**

- `status === "approved"` requires `approved_by` and `approved_at`.
- `status === "amended"` requires `change_reason`.
- `primary_metric_id` must not appear in `guardrail_metric_ids` or `secondary_metric_ids`.
- `confirmatory_slices` dimensions unique and ≤ 5.
- `exploratory_slices` dimensions may overlap with confirmatory but are labeled exploratory.
- `qj_relevance_plan.metrics` includes `ndcg@10` exactly once; other metric names unique.
- `qj_relevance_plan.mode === "guardrail"` requires `threshold` and `min_coverage`.
- `qj_relevance_plan.mode === "diagnostic"` must not set `threshold` (diagnostic does not gate).
- If `holdout.mode === "none"` and `status === "approved"`, require `holdout.waived === true`.
- `analysis_unit === "query"` should use `weighting: "query"` or `"impression"`; reject `"unit"` with a message.

- [ ] **Step 1: Write the failing test**

Test cases:
1. Valid approved plan with holdout random passes.
2. Six confirmatory slices fail.
3. Primary metric in guardrails fails.
4. `status: "approved"` without `approved_by`/`approved_at` fails.
5. `status: "amended"` without `change_reason` fails.
6. Guardrail QJ plan missing `threshold` fails.
7. Diagnostic QJ plan with `threshold` fails.
8. `holdout.mode: "none"` approved without `waived` fails.
9. `analysis_unit: "query"` with `weighting: "unit"` fails.
10. `alpha: 1` fails.
11. Missing `analysis_plan_version` fails.
12. `qj_relevance_plan.metrics` without `ndcg@10` fails.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test contracts/search/analysis-plan.test.mjs`
Expected: FAIL with `Cannot find module .../analysis-plan.mjs`.

- [ ] **Step 3: Implement schema + semantic validator**

Create the schema, a realistic example (`analysis_plan_version: 1`, query unit, primary `search_conversion`, guardrail `latency_p95`, three confirmatory slices `query_set|category_l1|intent_type`, random 10% holdout, QJ guardrail with `threshold: -0.02`, `min_coverage: 0.9`), and `analysis-plan.mjs`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test contracts/search/analysis-plan.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add contracts/search/schemas/analysis-plan.schema.json contracts/search/examples/analysis-plan.json contracts/search/analysis-plan.mjs contracts/search/analysis-plan.test.mjs
git commit -m "feat(contracts): define experiment analysis plans"
```

---

### Task 7: QJ relevance contract (paired replay + coverage)

**Files:**
- Create: `contracts/search/schemas/qj-relevance.schema.json`
- Create: `contracts/search/examples/qj-relevance.json`
- Create: `contracts/search/qj-relevance.mjs`
- Create: `contracts/search/qj-relevance.test.mjs`

**Interfaces:**
- Produces:
  - `validateQjRelevance(value: unknown): ValidationResult`
- Consumes: `validate`/`assertValid`.

**Schema fields:**

- `version` const 1
- `experiment_id` string
- `batch` integer ≥ 1
- `query_set_id` string
- `query_set_version` integer ≥ 1
- `frozen_query_count` integer ≥ 1
- `paired` boolean
- `mode` enum `diagnostic|guardrail`
- `threshold` optional number < 0
- `min_coverage` optional number 0–1
- `per_query_available` boolean
- `runs` array min 2 of:
  - `variant_key` string
  - `is_control` boolean
  - `qj_round_id` string
  - `judged_queries` integer ≥ 0
  - `metrics` object:
    - `ndcg` object `{ "10": number 0–1 }`
    - optional `by_category`: array `{ category_id, ndcg, n }`
    - optional `by_intent`: array `{ intent_type, ndcg, n }`
    - optional `by_frequency`: array `{ frequency_bucket, ndcg, n }`
- `relevance_coverage` number 0–1
- `online_coverage` number 0–1
- `verdict` enum `improved|unchanged|regressed|insufficient_data`
- `decision_impact` enum `none|investigate_relevance`
- `additionalProperties: false`

**Semantic checks:**

- Exactly one `is_control: true`; variant keys unique.
- All runs share the same `query_set_id` and `query_set_version`.
- `judged_queries <= frozen_query_count` for every run.
- If any run has `judged_queries < frozen_query_count`, then `paired === false` and `verdict === "insufficient_data"`.
- `paired === true` requires every run `judged_queries === frozen_query_count`.
- `relevance_coverage = min(judged_queries) / frozen_query_count` (allow 1e-9 rounding).
- `online_coverage` is independent and may be 0–1.
- `mode === "guardrail"` requires `threshold` and `min_coverage`.
- `mode === "diagnostic"` must not set `threshold`, and `decision_impact` must be `none`.
- `mode === "guardrail"`, `verdict === "regressed"`, and `relevance_coverage >= min_coverage` → `decision_impact === "investigate_relevance"`.
- If `per_query_available === false`, `by_intent` must be absent or empty; setting it is an error.

- [ ] **Step 1: Write the failing test**

Test cases:
1. Valid paired guardrail example with both runs 1000/1000 and coverage 1.0 passes.
2. One run 900/1000 → `insufficient_data`, `paired:false`; if the example still says `paired:true`, fail.
3. Missing control fails.
4. Duplicate variant keys fail.
5. Different query-set versions fail.
6. `relevance_coverage` not matching min judged / frozen fails.
7. Guardrail regression below threshold with coverage 0.95 and min 0.9 → `investigate_relevance`; if `decision_impact` is `none`, fail.
8. Diagnostic regression → `decision_impact: none`; setting `investigate_relevance` fails.
9. `per_query_available:false` with `by_intent` non-empty fails.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test contracts/search/qj-relevance.test.mjs`
Expected: FAIL with `Cannot find module .../qj-relevance.mjs`.

- [ ] **Step 3: Implement schema + semantic validator**

Create the schema, a realistic example (control/treatment, both 1000 judged, NDCG 0.72/0.69, by_category digital/apparel, by_intent target_finding/exploration, coverage 1.0/0.42, guardrail threshold -0.02, min_coverage 0.9, verdict `regressed`, decision_impact `investigate_relevance`), and `qj-relevance.mjs`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test contracts/search/qj-relevance.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add contracts/search/schemas/qj-relevance.schema.json contracts/search/examples/qj-relevance.json contracts/search/qj-relevance.mjs contracts/search/qj-relevance.test.mjs
git commit -m "feat(contracts): define paired QJ relevance diagnostics"
```

---

### Task 8: API examples, migration/compatibility docs, contract index

**Files:**
- Create: `contracts/search/api-examples.md`
- Create: `contracts/search/migration-compatibility.md`
- Create: `contracts/search/README.md`
- Create: `contracts/search/docs.test.mjs`
- Modify: root `README.md` (add a link under documentation/contracts)

**Interfaces:**
- No runtime exports. Docs test asserts required files and sections exist.

**Required content:**

`api-examples.md` must include request/response examples for:

- `assignment.resolve` with `context`, `eligible`, `assigned`, `variant_key`, `triggered`, `config_version`.
- `report.get` additive blocks `populations`, `slices`, `relevance`.
- `querySet.import` / `querySet.freeze`.
- `analysisPlan.approve`.
- `relevance.get` with paired runs and two coverages.

`migration-compatibility.md` must include:

- Legacy queries CSV `text,category,query_type,frequency` maps `query_type` → `frequency_bucket`; `intent_type` is a new optional column; old rows become `unknown`.
- Legacy experiments without analysis plan are `legacy`/exploratory; reports still work.
- Legacy QJ rounds without `query_set_id` are allowed; relevance block is `null`/unavailable.
- `report.get`/`report.export` old fields unchanged; new blocks additive.
- SDK/MCP old calls unchanged; query-set targeting is server-side in Phase 2.
- Query hash normalization versioning.
- Privacy/retention: query text defaults to hash + redacted text; raw text is opt-in per tenant; `unit_facts`/`cluster_facts` default 90-day retention; exports require permission.
- Rollback: contract artifacts are additive; no runtime migration in Phase 0; Phase 1+ migrations must be reversible per the design doc.

`README.md` must index the artifacts, link the design doc, explain `pnpm test:contracts`, and state that Phase 0 is runtime-agnostic.

`docs.test.mjs` asserts:

- All three docs exist and contain key terms: `query_type`, `intent_type`, `relevance_coverage`, `online_coverage`, `assignment.resolve`, `analysisPlan.approve`, `redacted`, `rollback`.
- The design doc path exists.
- `package.json` has `test:contracts`.
- `.github/workflows/ci.yml` contains `pnpm test:contracts`.

- [ ] **Step 1: Write the failing test**

Create `docs.test.mjs` with the assertions above (use `readFileSync` and `existsSync`).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test contracts/search/docs.test.mjs`
Expected: FAIL because docs are missing or terms absent.

- [ ] **Step 3: Write the docs**

Create the three docs and add the root README link. Keep examples aligned with the schemas from Tasks 3–7; do not introduce new field names.

- [ ] **Step 4: Run all contract tests**

Run: `pnpm test:contracts`
Expected: PASS for all eight test files.

- [ ] **Step 5: Commit**

```bash
git add contracts/search/api-examples.md contracts/search/migration-compatibility.md contracts/search/README.md contracts/search/docs.test.mjs README.md
git commit -m "docs(contracts): add search contract index and compatibility guide"
```

---

## Phase 0 Exit Criteria

- `pnpm test:contracts` passes locally and in CI.
- Every Phase 0 deliverable in the design doc maps to a file in `contracts/search/`.
- No production package changes: only root `package.json`, CI, root `README.md`, and `contracts/search/**`.
- Query identity vectors are published and referenced by the design doc/task 1.
- A reviewer can read `contracts/search/README.md` and find the canonical entry point for each contract.
- Phase 1 can start after M9 by porting `query-identity.mjs` into `packages/core` and reusing the vectors unchanged.

## Self-Review

**Spec coverage (Phase 0 only):**

- Query identity / vectors — Task 1.
- Context envelope / populations flags — Task 3.
- Dimension / taxonomy — Task 4.
- Query set / holdout / entry metadata — Task 5.
- Analysis plan / confirmatory slices / QJ plan / holdout waiver — Task 6.
- QJ paired replay / coverage / guardrail semantics — Task 7.
- API examples / migration / compatibility / index — Task 8.
- Security/privacy policy and migration rollback are documented in the design doc and referenced by Task 8; no runtime implementation in Phase 0.

**Type consistency:** All validators return `{ ok: true } | { ok: false; errors: string[] }`; all use `validate` from `validate.mjs`; all hash checks use `queryHash` from `query-identity.mjs`.

**Review Focus tests:**

- Query drift — Task 1 vectors.
- `query_type` vs intent — Task 5 rejects `query_type`; Task 8 migration doc.
- Partial QJ coverage — Task 7 tests 2 and 7.
- Confirmatory overreach — Task 6 tests 2–8.
- Legacy compatibility — Task 8 docs test and migration doc.

**Deliberate gaps:** Physical DB schema, HTTP field names, UI, and statistics implementation belong to Phase 1+ plans after M9. Phase 0 only pins contracts and conformance tests.
