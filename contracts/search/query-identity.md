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

## `external_query_id`

`external_query_id` is the `queryHash` of the normalized query. It is the
identifier shared with external systems (analytics, experiment assignment
logs, cross-service joins) and must be computed with this contract, not with an
ad-hoc hash. Because normalization happens before hashing, cosmetic
differences — casing, extra spaces, full-width characters — do not produce
distinct external query ids.

## Versioning

`QUERY_IDENTITY_VERSION` is `1` for this contract and is part of every contract
artifact in this directory.

Any change to the normalization steps, their order, or the hash algorithm is a
**breaking change to query identity**. Such a change requires:

1. Bumping `QUERY_IDENTITY_VERSION`.
2. Adding new vectors to `query-identity-vectors.json` that pin the new
   behavior (existing pinned vector values must not be silently rewritten).
3. Updating this document and every consumer that persists or joins on
   `external_query_id`.

Without a version bump, hashes produced by different runtimes could silently
diverge.

## Vectors and tests

`query-identity-vectors.json` pins the contract with eight vectors of shape
`{ input, normalized, sha256 }`. `query-identity.test.mjs` asserts that
`normalizeQuery` and `queryHash` reproduce every vector, that normalization is
idempotent, and that non-string input is rejected. Run the suite with:

```bash
pnpm test:contracts
```
