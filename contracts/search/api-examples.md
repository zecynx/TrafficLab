# Search experiment API examples

Conceptual request/response examples for the Phase 1-2 action surface. Phase 0
does not implement these actions; the payloads below are the contract surface
that the schemas and examples in this directory pin. Canonical schema-backed
artifacts carry `"version": 1`; action request/response wrappers may omit it
where the example shows. No field outside the committed schemas or design
actions is introduced here.

Canonical artifacts referenced by these examples:

- [examples/context-envelope.json](examples/context-envelope.json)
- [examples/query-set.json](examples/query-set.json) and
  [examples/query-set-entries.json](examples/query-set-entries.json)
- [examples/analysis-plan.json](examples/analysis-plan.json)
- [examples/qj-relevance.json](examples/qj-relevance.json)

## `assignment.resolve`

Server-side resolution is the authoritative assignment path for search
experiments. The client sends a context envelope; the server evaluates the
targeting rule, computes `eligible`, performs the hash assignment, applies the
trigger definition, and returns the assignment. Query-set membership is
evaluated on the server, never by shipping the query list to an SDK.

Request:

```json
{
  "context": {
    "version": 1,
    "request_id": "req_01J8Z3K4M5N6P7Q8R9S0T1V2W3",
    "unit_id": "query_3817285cdea2134f",
    "unit_type": "query",
    "query": "蓝牙耳机",
    "query_hash": "3817285cdea2134fcb8a679e1fad16a69a622ec53e2e9b1e35fd578eecba2c5c",
    "query_set_id": "query_set_search_core_v1",
    "category_id": "digital",
    "intent_types": ["target_finding"],
    "frequency_bucket": "head",
    "device": "mobile",
    "market": "CN",
    "locale": "zh-CN",
    "app_version": "2.4.0",
    "experiment_id": "exp_search_v1",
    "ts": 1765000000000
  }
}
```

Response:

```json
{
  "experiment_id": "exp_search_v1",
  "eligible": true,
  "assigned": true,
  "variant_key": "treatment",
  "triggered": true,
  "config_version": 1
}
```

If the context is out of targeting, `eligible` is `false`, `assigned` is
`false`, `variant_key` is `null`, `triggered` is `false`, and `config_version`
is still the frozen experiment config version. When no trigger definition
exists, `triggered` equals `assigned` explicitly rather than being implied.

## Event context compatibility

Event ingestion keeps the legacy `props` object and adds an optional `context`
envelope. Old events carry `props` and remain valid without `context`; no
migration is required. New events MAY add `context`, which is validated by
[schemas/context-envelope.schema.json](schemas/context-envelope.schema.json)
when present. `props` is not removed or renamed; `context` is additive.

Example event with both legacy `props` and the new `context`:

```json
{
  "event_name": "purchase",
  "event_id": "evt_01J8Z3K4M5N6P7Q8R9S0T1V2W3",
  "unit_id": "user-42",
  "experiment_id": "exp_search_v1",
  "variant_id": "treatment",
  "config_version": 1,
  "ts": 1765000000123,
  "props": {
    "value": 128,
    "currency": "CNY"
  },
  "context": {
    "version": 1,
    "request_id": "req_01J8Z3K4M5N6P7Q8R9S0T1V2W4",
    "unit_id": "query_3817285cdea2134f",
    "unit_type": "query",
    "query_hash": "3817285cdea2134fcb8a679e1fad16a69a622ec53e2e9b1e35fd578eecba2c5c",
    "query_set_id": "query_set_search_core_v1",
    "category_id": "digital",
    "intent_types": ["target_finding"],
    "frequency_bucket": "head",
    "ts": 1765000000123
  }
}
```

- Legacy events keep `props` and remain valid without `context`; consumers must
  tolerate either shape.
- New events MAY add optional `context`; validate it only when present.
- `props` is not removed or renamed. Do not dual-write the same meaning into
  both `props` and `context`.
- When an old producer stored `variant_id` in `props`, it maps to the context's
  `variant_key`; legacy `experimentId` maps to `experiment_id`. Map the value,
  do not write it to both places.
- Server/tenant-owned fields such as `tenant_id` are not part of the event
  payload; the server attaches them.
- A redacted context must omit `query` and carry only the canonical
  `query_hash`. Sending redacted text that does not hash to the canonical hash
  is invalid.

## `report.get`

`report.get` keeps its existing response fields unchanged (`experiment_id`,
`status`, `config_version`, `day_range`, `primary_metric_id`, `variants`,
`srm`, `guardrails`, `alerts`, `suggested_conclusion`, `computed_at`, plus the
`qj` and `sb` link blocks). Search experiments add three optional blocks:
`populations`, `slices`, and `relevance`.

Response additive blocks (existing fields omitted for brevity):

```json
{
  "populations": {
    "eligible": 128400,
    "assigned": 127980,
    "triggered": 121500,
    "exposed": 119200
  },
  "slices": [
    {
      "dimension": "intent_type",
      "value": "target_finding",
      "confirmatory": true,
      "n": 65000,
      "uplift": 0.012,
      "ci_low": 0.002,
      "ci_high": 0.022,
      "p_value": 0.014,
      "status": "ok"
    },
    {
      "dimension": "query_set",
      "value": "query_set_search_core_v1",
      "confirmatory": true,
      "n": 10000,
      "uplift": 0.004,
      "ci_low": -0.006,
      "ci_high": 0.014,
      "p_value": 0.43,
      "status": "insufficient_data"
    }
  ],
  "relevance": {
    "query_set_id": "qs_head_2026_12",
    "query_set_version": 1,
    "paired": true,
    "relevance_coverage": 1.0,
    "online_coverage": 0.42,
    "verdict": "regressed",
    "decision_impact": "investigate_relevance"
  }
}
```

`populations` is the eligible -> assigned -> triggered -> exposed funnel.
`slices` carries the analysis-plan dimensions; `confirmatory` is `true` only
for dimensions declared in `confirmatory_slices`. `relevance` summarizes the
QJ relevance contract; `relevance.get` returns the full paired artifact. All
three blocks are additive: legacy experiments and older clients continue to
work when the blocks are absent, and the Phase 1 report contract will pin the
inner slice fields.

## `querySet.import`

Import creates a draft query set. The artifact's `id` is the canonical
`query_set_id` referenced by analysis plans and QJ relevance; the action
surface may use `query_set_id` in the path or body while the artifact
serializes it as `id`. Entries may carry an optional `query_set_id` that must
equal the metadata `id`.

The server computes `query_hash` from `query_text` using the query identity
contract; a supplied hash must match the recomputed value. Raw-text imports are
normalized and hashed server-side before canonical storage. The request below
shows two representative entries with the computed hashes, so each entry is
directly schema-valid; the frozen artifact in the next section covers the full
six-entry set. Legacy CSV conversion rules live in
[migration-compatibility.md](migration-compatibility.md).

Request:

```json
{
  "query_set_id": "query_set_search_core_v1",
  "name": "Search core query set",
  "source": "manual",
  "taxonomy_versions": {
    "category": 1,
    "intent": 1,
    "frequency": 1
  },
  "holdout": {
    "mode": "random",
    "size": 0.1,
    "seed": "holdout-v1"
  },
  "entries": [
    {
      "version": 1,
      "query_hash": "bcefded7650a20e78887b20d19c8e364f318ff00d7afa0dc26e2b4d45bc1714c",
      "query_set_id": "query_set_search_core_v1",
      "external_query_id": "ext_qs_0001",
      "query_text": "wireless earbuds",
      "category_id": "digital",
      "intent_types": ["target_finding"],
      "intent_confidence": 0.95,
      "frequency_bucket": "head",
      "branded": false,
      "weight": 1,
      "attributes": {
        "locale": "en-US"
      }
    },
    {
      "version": 1,
      "query_hash": "3817285cdea2134fcb8a679e1fad16a69a622ec53e2e9b1e35fd578eecba2c5c",
      "query_set_id": "query_set_search_core_v1",
      "external_query_id": "ext_qs_0002",
      "query_text": "蓝牙耳机",
      "category_id": "digital",
      "intent_types": ["target_finding"],
      "intent_confidence": 0.92,
      "frequency_bucket": "head",
      "branded": false,
      "weight": 1,
      "attributes": {
        "locale": "zh-CN"
      }
    }
  ]
}
```

Response:

```json
{
  "version": 1,
  "id": "query_set_search_core_v1",
  "name": "Search core query set",
  "source": "manual",
  "status": "draft",
  "query_set_version": 1,
  "query_count": 2,
  "taxonomy_versions": {
    "category": 1,
    "intent": 1,
    "frequency": 1
  },
  "holdout": {
    "mode": "random",
    "size": 0.1,
    "seed": "holdout-v1"
  }
}
```

## `querySet.freeze`

Freezing validates every entry against the referenced taxonomy versions,
recomputes each `query_hash`, applies the holdout split, and creates the frozen
version that experiments reference. A frozen version is immutable; edits
produce a new `query_set_version`.

Request:

```json
{
  "query_set_id": "query_set_search_core_v1",
  "query_set_version": 1
}
```

Response (the canonical frozen artifact from
[examples/query-set.json](examples/query-set.json)):

```json
{
  "version": 1,
  "id": "query_set_search_core_v1",
  "name": "Search core query set",
  "source": "manual",
  "status": "frozen",
  "query_set_version": 1,
  "query_count": 6,
  "taxonomy_versions": {
    "category": 1,
    "intent": 1,
    "frequency": 1
  },
  "holdout": {
    "mode": "random",
    "size": 0.1,
    "seed": "holdout-v1"
  },
  "frozen_at": "2026-12-09T02:30:00Z",
  "created_by": "search-experiment-phase0"
}
```

## `analysisPlan.approve`

Approval moves a draft plan to `approved` and records the approver. A
confirmatory experiment must have an approved plan before launch; edits after
approval create a new `analysis_plan_version` with status `amended` and a
`change_reason`.

Request:

```json
{
  "experiment_id": "exp_search_v1",
  "analysis_plan_version": 1,
  "approved_by": "demo",
  "approved_at": "2026-12-09T02:30:00Z"
}
```

Response (the canonical approved plan from
[examples/analysis-plan.json](examples/analysis-plan.json)):

```json
{
  "version": 1,
  "analysis_plan_version": 1,
  "experiment_id": "exp_search_v1",
  "status": "approved",
  "primary_metric_id": "search_conversion",
  "guardrail_metric_ids": ["latency_p95"],
  "secondary_metric_ids": ["search_ctr"],
  "analysis_unit": "query",
  "confirmatory_slices": [
    { "dimension": "query_set" },
    { "dimension": "category_l1" },
    { "dimension": "intent_type" }
  ],
  "exploratory_slices": [
    { "dimension": "device" },
    { "dimension": "market" }
  ],
  "alpha": 0.05,
  "power": 0.8,
  "mde": 0.01,
  "sample_size": 10000,
  "duration_days": 14,
  "stopping_rule": "fixed",
  "multiple_testing": "holm",
  "weighting": "query",
  "triggered_analysis": "both",
  "holdout": { "mode": "random" },
  "qj_relevance_plan": {
    "query_set_id": "qs_head_2026_12",
    "mode": "guardrail",
    "metrics": ["ndcg@10", "by_category", "by_intent", "by_frequency"],
    "threshold": -0.02,
    "min_coverage": 0.9
  },
  "approved_by": "demo",
  "approved_at": "2026-12-09T02:30:00Z"
}
```

## `relevance.get`

`relevance.get` returns a paired QJ replay for the experiment's frozen query
set. Every run carries the same `query_set_id` and `query_set_version`; exactly
one run is the control. The response includes both coverage measures:
`relevance_coverage` (judged queries shared by the paired runs) and
`online_coverage` (the share of online experiment traffic represented by the
frozen query set).

Request:

```json
{
  "experiment_id": "exp_search_v1",
  "batch": 1
}
```

Response (abridged from
[examples/qj-relevance.json](examples/qj-relevance.json); the committed
example also shows `by_category`, `by_intent`, and `by_frequency` metrics):

```json
{
  "version": 1,
  "experiment_id": "exp_search_v1",
  "batch": 1,
  "query_set_id": "qs_head_2026_12",
  "query_set_version": 1,
  "frozen_query_count": 1000,
  "paired": true,
  "mode": "guardrail",
  "threshold": -0.02,
  "min_coverage": 0.9,
  "per_query_available": true,
  "runs": [
    {
      "variant_key": "control",
      "is_control": true,
      "qj_round_id": "qjr_2026_12_b1_control",
      "query_set_id": "qs_head_2026_12",
      "query_set_version": 1,
      "judged_queries": 1000,
      "metrics": { "ndcg": { "10": 0.72 } }
    },
    {
      "variant_key": "treatment",
      "is_control": false,
      "qj_round_id": "qjr_2026_12_b1_treatment",
      "query_set_id": "qs_head_2026_12",
      "query_set_version": 1,
      "judged_queries": 1000,
      "metrics": { "ndcg": { "10": 0.69 } }
    }
  ],
  "relevance_coverage": 1.0,
  "online_coverage": 0.42,
  "verdict": "regressed",
  "decision_impact": "investigate_relevance"
}
```

`relevance_coverage` is the minimum `judged_queries` across runs divided by
`frozen_query_count`. If any run judged fewer than the frozen count, the
contract forces `paired: false`, `verdict: "insufficient_data"`, and
`decision_impact: "none"`; partial coverage is never reported as a paired
regression. Guardrail mode also requires `threshold` and `min_coverage`.
