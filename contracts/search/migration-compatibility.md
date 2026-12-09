# Migration and compatibility

This document is the legacy contract for TrafficLab's search experiment work.
It defines how existing queries, experiments, QJ rounds, reports, SDK/MCP
clients, hashes, retention, and rollbacks behave while the additive Phase 1+
surfaces are introduced. Nothing here is implemented in Phase 0; the rules bind
the later migrations.

## Legacy queries CSV

The legacy query import header is:

```text
text,category,query_type,frequency
```

Mapping into a query set entry:

| Legacy column | Contract field | Rule |
| --- | --- | --- |
| `text` | `query_text` | The server computes `query_hash` with the query identity contract at import. Raw text follows the privacy policy below. |
| `category` | `category_id` | Code is carried over unchanged; it must exist in the frozen category taxonomy version. |
| `query_type` | `frequency_bucket` | This is the legacy name for the frequency bucket. `head`, `torso`, and `tail` map directly; blank or unrecognised values become `unknown`. |
| `frequency` | not stored | The raw query count is an input for deriving or validating the bucket. It is not a contract entry field. |

`query_type` must never be persisted as a query set entry property. The
canonical entry schema has `frequency_bucket`, and
`query-set.test.mjs` rejects `query_type` as a non-canonical field. Import
translates it before validation.

`intent_type` is a new optional column. When present, one intent code is
imported as `intent_types`; when absent (all old rows), the entry becomes
`"intent_types": ["unknown"]` with no `intent_confidence`. The CSV does not
carry a confidence, so confidence stays unset until a later classifier pass.

`unknown` is a reserved sentinel code for legacy rows without an intent label.
It is not a real intent, must not be used for new labels, and should be
excluded from intent-level uplift claims or reported as an explicit unknown
bucket.

Example legacy header with the optional column:

```text
text,category,query_type,frequency,intent_type
wireless earbuds,digital,head,12000,target_finding
蓝牙耳机,digital,head,11800,
```

The second row imports as intent `unknown`; the first imports as
`target_finding`.

## Legacy experiments without an analysis plan

Experiments created before analysis plans existed are marked `legacy` and are
exploratory. They do not need a pre-registered `analysisPlan.approve` record
and are not blocked from launch or reporting.

Reports still work:

- `report.get` returns the existing overall metrics, SRM, guardrails, alerts,
  suggested conclusion, and `qj`/`sb` blocks.
- Any slices computed for a legacy experiment are exploratory, never
  confirmatory, so they cannot be presented as pre-registered evidence.
- The additive `populations`, `slices`, and `relevance` blocks may be absent or
  `null`; clients must tolerate that.
- A legacy experiment can adopt an analysis plan later, but the plan starts a
  new approved version and does not retroactively make earlier slices
  confirmatory.

## Legacy QJ rounds without `query_set_id`

Old QueryJudge rounds may have no `query_set_id`. This remains allowed. The
existing `qj` report block keeps working exactly as before. There is no paired
relevance contract for such a round, so:

- `report.get` returns `relevance: null` (the block is unavailable).
- `relevance.get` cannot produce `relevance_coverage` or `online_coverage`
  claims for that round; it reports the relevance artifact as unavailable.
- No coverage, verdict, or `decision_impact` is fabricated for legacy rounds.

## Event context compatibility

Event ingestion is backward compatible with the legacy `props` object and adds
an optional `context` envelope. The rules are:

- Old events keep `props` and remain valid without `context`. No event
  migration is required; consumers must accept events that have no `context`.
- New events MAY add optional `context`, validated by
  [schemas/context-envelope.schema.json](schemas/context-envelope.schema.json)
  only when the field is present.
- `props` is not removed or renamed; `context` is additive. Do not dual-write
  the same meaning into both.
- When a legacy producer stored `variant_id` in `props`, consumers map it to
  the context's `variant_key`; legacy `experimentId` maps to `experiment_id`.
  Map the value instead of writing both fields.
- Server/tenant-owned fields such as `tenant_id` are attached by the server and
  are not part of the event payload.
- A redacted context must omit `query` and carry only the canonical
  `query_hash`. Redacted text that does not hash to the canonical hash is
  invalid.

## Query-set and analysis-plan holdout precedence

`QuerySet.holdout` and `AnalysisPlan.holdout` are different declarations that
must agree:

- `QuerySet.holdout` is the data-level split of the frozen set (mode, size,
  seed) recorded at freeze time.
- `AnalysisPlan.holdout` is the experiment-level confirmatory requirement. Its
  `waived` flag is authoritative for the confirmatory experiment; a query-set
  `waived` flag does not satisfy an analysis-plan waiver.
- For an approved analysis plan that references a frozen query set, the plan's
  holdout mode must match the query-set holdout mode. A mismatch is an invalid
  configuration, and Phase 1 must reject it when both artifacts are available.
  Phase 0 documents the rule only.

## `report.get` and `report.export`

All existing report fields keep their names and meanings: `experiment_id`,
`status`, `config_version`, `day_range`, `primary_metric_id`, `variants`,
`srm`, `guardrails`, `alerts`, `suggested_conclusion`, `computed_at`, `qj`,
and `sb`. The new `populations`, `slices`, and `relevance` blocks are
additive and optional.

`report.export` behavior is unchanged:

- CSV columns and metadata comments stay byte-compatible for existing
  consumers.
- JSON export returns the `report.get` payload, so it may include the new
  optional blocks.
- New slice and QJ relevance exports use JSON or a new export format; they do
  not add columns to the legacy CSV.

Additive means clients must ignore unknown keys and treat missing new blocks
as unavailable, never as zero.

## SDK and MCP compatibility

Existing SDK and MCP calls are unchanged:

- `assignment.assign`, config polling, event tracking, and all current SDK
  method signatures behave as before.
- MCP tool names are still action names with dots replaced by underscores;
  new actions appear as new tools and do not rename or remove old ones.
- New request parameters are optional; omitted parameters preserve old
  behavior.

Query-set targeting is server-side in Phase 2. Query-set membership is not
shipped in SDK config bundles, and SDKs do not receive the full query list.
Query-level experiments use `assignment.resolve`, or a short-lived
server-issued `eligibility_token` that the SDK verifies.

## Query hash normalization versioning

`query_hash` is SHA-256 over the normalized query text. Normalization is, in
order: Unicode NFKC, trim, collapse consecutive whitespace to one ASCII space,
and lowercase (locale-independent). The contract version is
`QUERY_IDENTITY_VERSION = 1`; see [query-identity.md](query-identity.md) and
[query-identity-vectors.json](query-identity-vectors.json).

Any change to the normalization steps, their order, or the hash algorithm is a
breaking query-identity change:

1. Bump `QUERY_IDENTITY_VERSION`.
2. Add new vectors pinning the new behavior; never silently rewrite existing
   pinned vector values.
3. Update every consumer that persists or joins on `query_hash`.
4. Provide a migration or dual-read path for stored hashes before switching
   joins.

`query_hash` is the canonical join key. `external_query_id` is an optional
caller-supplied identifier stored alongside a query; it is stable but not
canonical. Backfill or alias external ids when adopting this contract, but do
not migrate joins off `query_hash` and onto `external_query_id`.

Without the bump, runtimes can silently disagree on identity. Import computes
the hash once; server-side resolution normalizes raw queries with the same
contract; SDKs must use the same version.

## Privacy and retention

Query text may contain personal information. The defaults are:

- Store the query hash plus `redacted` text. Raw query text is opt-in per
  tenant, and may be encrypted or omitted entirely.
- `unit_facts` and `cluster_facts` store hashed IDs only, never raw query text.
- `unit_facts` and `cluster_facts` default to 90-day retention; the window is
  configurable per tenant.
- Exports and APIs that expose query-level text or facts require permission.
  The full tenant export remains tenant-admin only, and report/relevance reads
  use the existing report permissions.
- High-volume experiments may sample; single-query detail is limited to the
  top-N or diagnostic sets rather than becoming a default rollup dimension.

Phase 0 documents the policy only. Phase 1+ implements retention, redaction,
and permission checks.

## Rollback

Contract artifacts are additive: new files, new optional blocks, new tables,
and new columns. Phase 0 introduces no runtime migration at all, so rolling
back Phase 0 is simply reverting documentation and test wiring.

Phase 1+ migrations must be reversible per the design doc. The required
rollback properties are:

- A migration has a tested down path (or an additive-only equivalent) before
  it ships; the D1 migration list and CI stay green.
- Old code can keep reading while new tables/columns exist; new writers can be
  disabled by feature flag without corrupting old paths.
- Report blocks are additive, so disabling `populations`, `slices`, or the QJ
  `relevance` block returns readers to the old report shape; historical rows
  are not rewritten.
- Query set and analysis plan versions are immutable, so rolling back a
  rollout never mutates a frozen artifact. A bad plan or query set is replaced
  by a new version, not edited in place.
- Deployment rollback leaves additive tables in place. A destructive down
  migration is only allowed after backups and an explicit data-retention
  review.

## Compatibility matrix

| Surface | Legacy behavior | New behavior | Rollback |
| --- | --- | --- | --- |
| Queries CSV | `text,category,query_type,frequency` | `query_type` maps to `frequency_bucket`; optional `intent_type`; missing intent becomes `unknown` | Re-import the old CSV into a new query set version |
| Experiments | No analysis plan | `legacy` exploratory; reports work; no confirmatory slices | Remove the plan reference; experiment stays legacy |
| QJ rounds | No `query_set_id` | Allowed; `relevance` is `null`/unavailable | Keep the legacy `qj` block |
| `report.get` | Existing fields | Additive `populations`, `slices`, `relevance` | Ignore or disable the new blocks |
| `report.export` | Existing CSV columns | CSV unchanged; JSON may gain blocks | Old parsers keep working |
| SDK / MCP | Existing calls and tool names | New optional actions/parameters only | Omit new parameters |
| Query identity | Normalization v1 | Versioned hashes and vectors | Keep v1 readers until hashes are migrated |
| Retention | Existing rollups | Hashed facts, 90-day default, permissioned exports | Restore the previous retention setting |
