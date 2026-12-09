# Search experiment contracts (Phase 0)

Runtime-agnostic contract artifacts for TrafficLab's search experiment program.
Phase 0 pins domain shapes, examples, and compatibility rules only. Nothing in
this directory is wired into `packages/worker`, `packages/web`, `packages/sdk`,
or `packages/mcp`; Phase 0 makes no runtime or production behavior changes.

The design authority is the
[search experiment analysis design](../../docs/superpowers/specs/2026-12-08-search-experiment-analysis-design.md).
Phase 1+ implementation starts after M9, which is a separate prerequisite plan.
The platform architecture is documented in
[docs/2026-12-05-traffic-lab-design.md](../../docs/2026-12-05-traffic-lab-design.md).
Phase 1 ports the Node conformance reference `query-identity.mjs` into
`packages/core` and reuses `query-identity-vectors.json` unchanged. Other
runtimes must reproduce the same vectors with a runtime-appropriate SHA-256
(for example Web Crypto), not by importing `node:crypto`.

Phase 1 implements the dimensional measurement contract in `packages/core`
(`dimension_sets`, `rollup_facts`, and the `report.slices` action). The Phase 0
files in this directory remain the authority for artifact shapes and
semantics; the implementation adds physical tables and a read path without
changing any contract payload.

Schema-backed contract artifacts carry `"version": 1`. Changes are additive; a
breaking shape change requires a new contract version and new conformance
vectors. Action request/response wrappers may omit a version where the API
examples show. Query hash normalization is versioned separately by
`QUERY_IDENTITY_VERSION` (see [query-identity.md](query-identity.md)).

## Canonical entry points

| Family | Canonical contract | Runtime helper | Example | Test |
| --- | --- | --- | --- | --- |
| Query identity | [query-identity.md](query-identity.md) | [query-identity.mjs](query-identity.mjs) | [query-identity-vectors.json](query-identity-vectors.json) | [query-identity.test.mjs](query-identity.test.mjs) |
| Context envelope | [context-envelope.schema.json](schemas/context-envelope.schema.json) | [context-envelope.mjs](context-envelope.mjs) | [context-envelope.json](examples/context-envelope.json) | [context-envelope.test.mjs](context-envelope.test.mjs) |
| Dimensions and taxonomies | [dimension.schema.json](schemas/dimension.schema.json), [taxonomy.schema.json](schemas/taxonomy.schema.json) | [dimension-taxonomy.mjs](dimension-taxonomy.mjs) | [dimension.json](examples/dimension.json), [taxonomy-category.json](examples/taxonomy-category.json), [taxonomy-intent.json](examples/taxonomy-intent.json), [taxonomy-frequency.json](examples/taxonomy-frequency.json) | [dimension-taxonomy.test.mjs](dimension-taxonomy.test.mjs) |
| Query sets | [query-set.schema.json](schemas/query-set.schema.json), [query-set-entry.schema.json](schemas/query-set-entry.schema.json) | [query-set.mjs](query-set.mjs) | [query-set.json](examples/query-set.json), [query-set-entries.json](examples/query-set-entries.json) | [query-set.test.mjs](query-set.test.mjs) |
| Analysis plans | [analysis-plan.schema.json](schemas/analysis-plan.schema.json) | [analysis-plan.mjs](analysis-plan.mjs) | [analysis-plan.json](examples/analysis-plan.json) | [analysis-plan.test.mjs](analysis-plan.test.mjs) |
| QJ relevance | [qj-relevance.schema.json](schemas/qj-relevance.schema.json) | [qj-relevance.mjs](qj-relevance.mjs) | [qj-relevance.json](examples/qj-relevance.json) | [qj-relevance.test.mjs](qj-relevance.test.mjs) |
| Schema validator | [validate.mjs](validate.mjs) | [validate.mjs](validate.mjs) | n/a | [validate.test.mjs](validate.test.mjs) |
| API examples | [api-examples.md](api-examples.md) | n/a | n/a | [docs.test.mjs](docs.test.mjs) |
| Legacy and migration | [migration-compatibility.md](migration-compatibility.md) | n/a | n/a | [docs.test.mjs](docs.test.mjs) |

The two docs above are the canonical map from the contracts to the action
surface (`assignment.resolve`, `querySet.import`, `querySet.freeze`,
`analysisPlan.approve`, `report.get`, `relevance.get`) and to the legacy CSV,
QJ, SDK/MCP, privacy, and rollback rules. Read them before wiring a runtime.

## Query-set identity and entry ownership

The query-set artifact's `id` is the canonical `query_set_id`. Analysis-plan
and QJ relevance references use that value, and `querySet.import` /
`querySet.freeze` requests use it as `query_set_id` in the path or body. The
artifact serializes the same value as `id`; the two names never denote
different identifiers.

Query-set entries may carry an optional `query_set_id`. When present it must
equal the metadata `id`, and `query-set.mjs` rejects a mismatch. Entries
without it inherit their owner from the metadata artifact. `query_hash` is
always the canonical per-query identity; `external_query_id`, when present, is
optional caller metadata stored alongside and is never used as the join key
(see [query-identity.md](query-identity.md)).

## Holdout precedence

`QuerySet.holdout` is the data-level split of the frozen set (mode, size, seed)
recorded when the set is frozen. `AnalysisPlan.holdout` is the experiment-level
confirmatory requirement, and the plan's `waived` flag is authoritative for the
confirmatory experiment: a query-set `waived` flag does not satisfy an
analysis-plan waiver. For an approved plan that references a frozen query set,
the plan's holdout mode must match the query-set holdout mode; a mismatch is an
invalid configuration and Phase 1 must reject it when both artifacts are
available. Phase 0 documents the cross-artifact rule only.

## Derived and runtime-owned fields

Some fields in the design model are intentionally absent from Phase 0 artifact
payloads:

- `tenant_id`: server/tenant isolation, not part of artifact payloads. It is
  attached by the runtime, never trusted from client input.
- Taxonomy `hash`: derived from the canonical definition in Phase 1; it is not
  stored in the Phase 0 taxonomy examples.
- Category node `path`: derived from the parent chain; it is not stored in the
  taxonomy payload.
- `QjRelevancePlan.pre_registered`: represented for now by the analysis plan's
  `status: "approved"` plus `approved_at`; a separate flag is deferred to
  Phase 1.

## Running the contracts

```bash
pnpm test:contracts
```

This expands to `node --test contracts/search/*.test.mjs` and uses only Node
built-ins (`node:test`, `node:assert/strict`, `node:fs`, `node:path`). It
requires Node `>=22.12`; no runtime dependencies are added for contract tests.

`docs.test.mjs` keeps the set honest: all three contract docs must exist, the
required terms (including `query_type`, `intent_type`, `external_query_id`,
`props`, `context`, `query_set_id`, `tenant_id`, `pre_registered`, the
holdout-mode rule, `relevance_coverage`, `online_coverage`,
`assignment.resolve`, `analysisPlan.approve`, `redacted`, and `rollback`) must
appear collectively across them, this README must name every canonical
artifact, the analysis design doc must be committed, and the root
`package.json` plus CI must keep `test:contracts` wired. The docs test does not
assert where the root `README.md` links this index.

## Phase 0 boundaries

- No production package changes. Contracts stay runtime-agnostic and the
  helpers are imported only by the contract tests.
- Legacy compatibility is documented, not implemented. See
  [migration-compatibility.md](migration-compatibility.md).
- Statistics, physical DB schema, HTTP transport details, and UI belong to
  Phase 1+ plans after M9.
