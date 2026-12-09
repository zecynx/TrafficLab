# Query identity

Contract version: `1` (`QUERY_IDENTITY_VERSION` in `query-identity.mjs`).

Query identity defines how a raw search query string is converted into a
stable, cross-runtime key. Consumers on every runtime (worker, web, SDK, MCP)
must use these functions rather than reimplementing normalization, so the same
input always maps to the same identity.

## Algorithm

`normalizeQuery(value)` applies, in order:

1. **NFKC** Unicode normalization (`String.prototype.normalize("NFKC")`).
   Compatibility forms collapse to their canonical equivalents, e.g. full-width
   `ＡＢＣ　１２３` → `ABC 123`.
2. **Trim** leading and trailing whitespace.
3. **Collapse** every run of consecutive whitespace to a single ASCII space
   (`/\s+/g` → `" "`).
4. **Lowercase** (`String.prototype.toLowerCase()`), e.g. `iPhone 15` →
   `iphone 15`.

The function throws `TypeError` for any non-string input; callers must validate
input before normalizing.

`queryHash(value)` normalizes the input with the rule above, UTF-8 encodes the
normalized string, and returns the SHA-256 digest as a 64-character lowercase
hex string. Empty input and whitespace-only input both normalize to `""` and
therefore share the SHA-256 of the empty string:
`e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.

## `query_hash` and `external_query_id`

`query_hash` is the canonical cross-system identity for a query. It is the
value to join on across TrafficLab, search services, analytics, and QJ, and it
is always computed by `queryHash` from normalized text.

`external_query_id` is an **optional caller-supplied identifier** that an
integrator may already have, such as a legacy analytics query id, a vendor
catalog key, or an internal query record id. When present it is stored
alongside the query, for example on a query set entry. It is never computed by
normalization or hashing, and this contract does not define how it is
generated. A normalization change affects `query_hash` only; the stored
`external_query_id` stays exactly as the caller supplied it.

Joins use `query_hash`. `external_query_id` is metadata that can be backfilled
or aliased; it is stable but not canonical, so it must not replace
`query_hash` in join keys or in deduplication.

## Versioning

`QUERY_IDENTITY_VERSION` is `1` for this contract and governs
`query-identity-vectors.json`. Schema-backed contract artifacts carry their own
contract `version: 1`; action request/response wrappers may omit the version
where the API examples show. The query hash vectors are versioned separately
from those artifact shapes.

Any change to the normalization steps, their order, or the hash algorithm is a
**breaking change to query identity**. Such a change requires:

1. Bumping `QUERY_IDENTITY_VERSION`.
2. Adding new vectors to `query-identity-vectors.json` that pin the new
   behavior (existing pinned vector values must not be silently rewritten).
3. Updating this document and every consumer that persists or joins on
   `query_hash`.

Without a version bump, hashes produced by different runtimes could silently
diverge.

## Vectors and tests

`query-identity-vectors.json` pins the runtime-agnostic contract with eight
vectors of shape `{ input, normalized, sha256 }`. `query-identity.mjs` is the
**Node conformance reference implementation**, built on `node:crypto`. Phase 1+
runtimes must use a runtime-appropriate SHA-256 (for example Web Crypto
`crypto.subtle.digest`) and reproduce the same vectors; non-Node runtimes must
not import `node:crypto`. `query-identity.test.mjs` asserts that
`normalizeQuery` and `queryHash` reproduce every vector, that normalization is
idempotent, and that non-string input is rejected. Run the suite with:

```bash
pnpm test:contracts
```
