# Search experiment contracts (Phase 0)

Runtime-agnostic contract artifacts for TrafficLab's search experiment program.
Phase 0 pins domain shapes, examples, and compatibility rules only. Nothing in
this directory is wired into `packages/worker`, `packages/web`, `packages/sdk`,
or `packages/mcp`; Phase 0 makes no runtime or production behavior changes.

The design authority is the
[search experiment analysis design](../../docs/superpowers/specs/2026-12-08-search-experiment-analysis-design.md)
(M9), with the platform architecture in
[docs/2026-12-05-traffic-lab-design.md](../../docs/2026-12-05-traffic-lab-design.md).
Phase 1 ports `query-identity.mjs` into `packages/core` and reuses
`query-identity-vectors.json` unchanged.

Every contract artifact carries `"version": 1`. Changes are additive; a
breaking shape change requires a new contract version and new conformance
vectors. Query hash normalization has its own version (see
[query-identity.md](query-identity.md)).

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
| API examples | [api-examples.md](api-examples.md) | n/a | n/a | n/a | [docs.test.mjs](docs.test.mjs) |
| Legacy and migration | [migration-compatibility.md](migration-compatibility.md) | n/a | n/a | n/a | [docs.test.mjs](docs.test.mjs) |

The two docs above are the canonical map from the contracts to the action
surface (`assignment.resolve`, `querySet.import`, `querySet.freeze`,
`analysisPlan.approve`, `report.get`, `relevance.get`) and to the legacy CSV,
QJ, SDK/MCP, privacy, and rollback rules. Read them before wiring a runtime.

## Running the contracts

```bash
pnpm test:contracts
```

This expands to `node --test contracts/search/*.test.mjs` and uses only Node
built-ins (`node:test`, `node:assert/strict`, `node:fs`, `node:path`). It
requires Node `>=22.12`; no runtime dependencies are added for contract tests.

`docs.test.mjs` keeps the set honest: all three contract docs must exist, the
required terms (`query_type`, `intent_type`, `relevance_coverage`,
`online_coverage`, `assignment.resolve`, `analysisPlan.approve`, `redacted`,
`rollback`) must appear collectively across them, this README must name every
canonical artifact, the analysis design doc must be committed, and the root
`package.json` plus CI must keep `test:contracts` wired. The docs test does not
assert where the root `README.md` links this index.

## Phase 0 boundaries

- No production package changes. Contracts stay runtime-agnostic and the
  helpers are imported only by the contract tests.
- Legacy compatibility is documented, not implemented. See
  [migration-compatibility.md](migration-compatibility.md).
- Statistics, physical DB schema, HTTP transport details, and UI belong to
  Phase 1+ plans after M9.
