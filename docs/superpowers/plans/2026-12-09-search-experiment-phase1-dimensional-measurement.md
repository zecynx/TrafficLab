# TrafficLab Search Experiment Phase 1 — Dimensional Measurement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make existing TrafficLab experiments sliceable by low/medium-cardinality dimensions without changing the overall report, by adding dimension sets, additive rollup facts, event-context dimension extraction, a per-slice query API with SRM/CI, and a Slice explorer.

**Architecture:** Keep the existing `rollups` table and `report.get` as the overall report of record. Add an additive `dimension_sets` + `rollup_facts` path that is dual-written from event ingestion and backfill; `report.slices` reads the facts and joins the canonical dimension-set rows. The active Phase 1 dimensions are `device`, `market`, `category_l1`, and `intent_type` (all available from the Phase 0 event context / `props` payload); query_set and frequency are Phase 2 because they need frozen query-set metadata. Overall stays on `rollups`; facts are for slices and data quality until a later backfill flips the source.

**Tech Stack:** TypeScript on Node 22.12+, `packages/core` (Hono, Drizzle, SQLite/D1), Vitest, Vue 3 + `packages/web` UI primitives, drizzle-kit migrations, Cloudflare D1 parameter limits.

**Spec:** `docs/superpowers/specs/2026-12-08-search-experiment-analysis-design.md` (Phase 1 section; §5.4 dimension/rollup semantics; §5.6 QJ is out of scope here)

## Global Constraints

- **Behavior freeze:** existing HTTP paths, response shapes, status codes, error codes, permissions, audit, trust, demo guards, and `/v1`/`/api` parity must not change. `report.get` keeps its existing fields and overall numbers.
- **Core boundary:** `packages/core` must not import `@cloudflare/*`, `cloudflare:workers`, or `drizzle-orm/d1`; no `db.batch(` or `.run(sql` appears in core. Use the `Database` port.
- **Additive schema only:** new `dimension_sets` and `rollup_facts` tables; existing `rollups` stays and is still written. Migrations only via `drizzle-kit generate`; never hand-edit `drizzle/meta/_journal.json`.
- **D1 limit:** a D1 statement has at most 100 bound parameters. `rollup_facts` has 13 insert columns, so write at most **7 facts per statement**.
- **Active dimensions (Phase 1):** `device`, `market`, `category_l1`, `intent_type`. Each fact tuple contains all four keys, using the reserved sentinel `__unknown__` for a missing/invalid value. `__all__` is the reserved overall dimension-set id.
- **Query identity:** port the Phase 0 vectors unchanged. Core uses Web Crypto SHA-256 so it stays runtime-neutral; the Phase 0 contract's Node helper is only a conformance reference.
- **Privacy:** never store raw query text in facts. Context may contain `query_hash`; dimension extraction ignores raw query text.
- **Tenant isolation:** `report.slices` resolves the experiment through the caller's tenant and returns 404 for a cross-tenant id.
- **No production web redesign:** add one Slice explorer component and one report-section integration; keep the existing page layout and UI primitives.
- **Tests:** `packages/core` tests use `openTestDb()` (in-memory SQLite + all migrations). Do not add runtime dependencies. Web tests follow the existing source-inspection/pure-helper style.
- **Commit only the files listed for each task** (plus the generated migration from Task 3).

## Review Focus

1. **Overall drift:** after dual-writing facts, `report.get` must return exactly the same overall numbers as before; `rollups` remains the source of overall, and facts never feed it.
2. **Dimension identity:** canonical JSON key order, `__unknown__` normalization, and the `__all__` sentinel must be stable across Node/Worker and across event batches; two identical tuples must hash to one `dimension_set_id`.
3. **Underpowered slices:** a slice with small `n`, no exposures, or per-slice SRM breach must be `insufficient_data` / `srm_breached` and must not surface a significant result. Coverage with no context sampling must be `unknown`, never `0`.
4. **Backfill contamination:** backfill rows have no dimensions; they may write only `__all__` facts, must be excluded from slice values, and must not inflate the missing-dimension rate.
5. **D1 query shape:** slice reads must filter `dimension_set_id != '__all__'`, use the composite index, and stay under the 100-parameter limit on writes.

---

## File Structure

```
packages/core/src/
  query/identity.ts                 query normalization + async Web Crypto SHA-256
  dimensions/registry.ts            active dimension definitions + sentinel
  dimensions/extract.ts             context/props → normalized dimension tuple
  dimensions/sets.ts                canonical JSON + hash + dimension-set upsert
  dimensions/facts.ts               additive/overwrite rollup-fact writer (7/statement)
  dimensions/index.ts               public exports
  reports/metrics.ts                shared metric sample comparison + 95% CI
  reports/slices.ts                 slice aggregation, per-slice SRM, data quality
  actions/report-slices.ts          report.slices action
  db/schema.ts                      dimensionSets + rollupFacts (additive)
  actions/event.ts                  accept optional context; backfill __all__ facts
  queues/event-ingest.ts            extract dimensions; dual-write facts
  ports.ts                          EventInput.context?: EventContext
packages/core/drizzle/0012_*.sql    generated migration
packages/core/test/
  metrics.test.ts
  dimensions.test.ts
  dimensions-db.test.ts
  dimensions-facts.test.ts
  event-facts.test.ts
  slices.test.ts
  report-slices-action.test.ts
  slices-index.test.ts
packages/web/src/
  components/SliceExplorer.vue
  utils/slice-format.ts
  utils/slice-format.test.ts
  pages/ExperimentDetailPage.vue    render SliceExplorer after guardrails
  locales/zh-CN.ts                  page.sliceExplorer strings
```

---

### Task 1: Shared metric comparison and confidence intervals

**Files:**
- Create: `packages/core/src/reports/metrics.ts`
- Modify: `packages/core/src/reports/compute.ts` (replace private metric math with the shared module; no behavior change)
- Test: `packages/core/test/metrics.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface MetricSample {
    numerator: number;
    denominator: number;
    sumSquares: number;
    legacyRows: number;
    value: number | null;
  }
  export const EMPTY_METRIC_SAMPLE: MetricSample;
  export interface MetricComparison {
    pValue: number | null;
    ciLow: number | null;
    ciHigh: number | null;
    standardError: number | null;
    testable: boolean;
  }
  export function meanVariance(sample: MetricSample): number;
  export function compareMetric(
    aggregation: MetricAggregation,
    control: MetricSample,
    variant: MetricSample,
  ): MetricComparison;
  ```
- Consumes: `MetricAggregation` from `../db/schema`; `zTestTwoProps`, `poissonRateTest`, `welchTTest` from `../stats/tests`.
- `compareMetric` preserves the current p-value semantics exactly (rate z-test, count Poisson, mean Welch t) and adds a 95% normal-approximation CI for `variant - control`:
  - rate: `SE = sqrt(p1(1-p1)/n1 + p2(1-p2)/n2)`; values outside `[0,1]` → no CI.
  - count: `SE = sqrt(v1/n1 + v2/n2)` using the two rate values.
  - mean: `SE = sqrt(var1/n1 + var2/n2)`; fewer than 2 rows, zero variance, or legacy rows → no CI.
  - `Z_95 = 1.959963984540054`; CI is `diff ± Z_95 * SE`.
- `compute.ts` must import `MetricSample`/`EMPTY_METRIC_SAMPLE`/`compareMetric` and use `compareMetric(...).pValue`; delete its private `MetricAccumulator`, `meanVariance`, and `significanceFor` (re-export only if an existing import needs it).

- [ ] **Step 1: Write the failing test**

`packages/core/test/metrics.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { compareMetric, meanVariance } from "../src/reports/metrics";

const rate = (numerator: number, denominator: number) => ({
  numerator,
  denominator,
  sumSquares: 0,
  legacyRows: 0,
  value: numerator / denominator,
});

describe("compareMetric", () => {
  it("returns the same two-sided rate p-value and a 95% CI", () => {
    const result = compareMetric("rate", rate(200, 1000), rate(250, 1000));
    expect(result.pValue).toBeCloseTo(0.00742, 3);
    expect(result.ciLow).toBeCloseTo(0.01346, 3);
    expect(result.ciHigh).toBeCloseTo(0.08654, 3);
    expect(result.testable).toBe(true);
  });

  it("returns no CI for degenerate or legacy samples", () => {
    expect(compareMetric("rate", rate(0, 0), rate(1, 10)).ciLow).toBeNull();
    expect(
      compareMetric("mean", { ...rate(10, 10), sumSquares: 0, legacyRows: 1 }, rate(10, 10)).ciLow,
    ).toBeNull();
  });

  it("computes the unbiased sample variance for mean metrics", () => {
    // Sample [3, 4, 5]: sum = 12, sum of squares = 50, mean = 4, s² = 1.
    expect(
      meanVariance({ numerator: 12, denominator: 3, sumSquares: 50, legacyRows: 0, value: 4 }),
    ).toBeCloseTo(1, 10);
  });
});
```
These constants are pinned: pooled rate z-test for `0.20/1000` vs `0.25/1000` gives p ≈ 0.0074197; the unpooled 95% CI is ≈ `[0.0134636, 0.0865364]`. If the implementation intentionally changes the formula, update the test and the plan together.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @trafficlab/core test test/metrics.test.ts`
Expected: FAIL with `Cannot find module .../reports/metrics`.

- [ ] **Step 3: Implement `metrics.ts` and rewire `compute.ts`**

Move the existing `MetricAccumulator`/`meanVariance`/`significanceFor` logic from `compute.ts` into `metrics.ts`. Preserve every guard and formula. Add CI computation only after the p-value is testable. `compute.ts` keeps its public behavior and existing report tests must stay green.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @trafficlab/core test test/metrics.test.ts`
Expected: PASS.
Run: `pnpm --filter @trafficlab/core test test/reports.test.ts`
Expected: PASS (overall report p-values unchanged).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/reports/metrics.ts packages/core/src/reports/compute.ts packages/core/test/metrics.test.ts
git commit -m "refactor(core): share metric comparison and add 95% confidence intervals"
```

---

### Task 2: Query identity and dimension extraction

**Files:**
- Create: `packages/core/src/query/identity.ts`
- Create: `packages/core/src/dimensions/registry.ts`
- Create: `packages/core/src/dimensions/extract.ts`
- Create: `packages/core/src/dimensions/index.ts`
- Modify: `packages/core/src/ports.ts` (define `EventContext` next to `EventInput`)
- Modify: `packages/core/package.json` (exports `./query/identity`, `./dimensions`)
- Test: `packages/core/test/dimensions.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const QUERY_IDENTITY_VERSION = 1;
  export function normalizeQuery(value: string): string;
  export function queryHash(value: string): Promise<string>; // Web Crypto SHA-256 hex

  export const ACTIVE_DIMENSIONS = ["device", "market", "category_l1", "intent_type"] as const;
  export type ActiveDimension = (typeof ACTIVE_DIMENSIONS)[number];
  export const UNKNOWN_DIMENSION_VALUE = "__unknown__";
  export interface DimensionDefinition {
    key: ActiveDimension;
    label: string;
    kind: "categorical";
    source: "request_context";
    cardinality: "low" | "medium";
    status: "active";
  }
  export const DIMENSION_REGISTRY: readonly DimensionDefinition[];
  export type DimensionValues = Record<ActiveDimension, string>;
  export function extractDimensionValues(event: {
    context?: EventContext;
    props?: Record<string, unknown>;
  }): DimensionValues;
  ```
- `packages/core/src/ports.ts` defines the `EventContext` interface next to `EventInput` (the type source of truth):
  ```ts
  export interface EventContext {
    device?: "desktop" | "mobile" | "tablet" | "unknown" | string;
    market?: string;
    category_id?: string;
    intent_types?: string[];
    frequency_bucket?: string;
    query_set_id?: string;
    branded?: boolean;
    eligible?: boolean;
    assigned?: boolean;
    triggered?: boolean;
    exposed?: boolean;
    query_hash?: string;
  }
  ```
  `dimensions/extract.ts` imports it as a type; `dimensions/index.ts` may re-export it for convenience. This is the dimension-bearing subset of the Phase 0 envelope; full envelope validation remains Phase 2 work.
- `normalizeQuery` is exactly NFKC → trim → collapse whitespace → lowercase. `queryHash` uses `crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized))` and lowercase hex. It is async; callers await.
- `extractDimensionValues` reads context first, then `props`:
  - `device` ← `context.device ?? props.device`; allowed `desktop|mobile|tablet|unknown`; anything else → `__unknown__`.
  - `market` ← `context.market ?? props.market`.
  - `category_l1` ← `context.category_id ?? props.category_l1 ?? props.category_id`.
  - `intent_type` ← `context.intent_types?.[0] ?? props.intent_type`.
  - Values: string only, NFKC, trim, collapse whitespace, lowercase, max 64 chars; empty/non-string → `__unknown__`.
- `DIMENSION_REGISTRY` has exactly the four definitions; cardinality `low` for device/market, `medium` for category_l1/intent_type.

- [ ] **Step 1: Write the failing test**

`packages/core/test/dimensions.test.ts`:
```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { queryHash, normalizeQuery, QUERY_IDENTITY_VERSION } from "../src/query/identity";
import {
  ACTIVE_DIMENSIONS,
  DIMENSION_REGISTRY,
  extractDimensionValues,
  UNKNOWN_DIMENSION_VALUE,
} from "../src/dimensions";

const vectors = JSON.parse(
  readFileSync(new URL("../../../contracts/search/query-identity-vectors.json", import.meta.url), "utf8"),
) as { input: string; normalized: string; sha256: string }[];

describe("query identity port", () => {
  it("reproduces every Phase 0 vector", async () => {
    expect(QUERY_IDENTITY_VERSION).toBe(1);
    for (const vector of vectors) {
      expect(normalizeQuery(vector.input)).toBe(vector.normalized);
      await expect(queryHash(vector.input)).resolves.toBe(vector.sha256);
    }
  });
});

describe("dimension extraction", () => {
  it("has exactly the four active dimensions", () => {
    expect(ACTIVE_DIMENSIONS).toEqual(["device", "market", "category_l1", "intent_type"]);
    expect(DIMENSION_REGISTRY).toHaveLength(4);
  });

  it("prefers context and falls back to props, with __unknown__ for missing values", () => {
    expect(
      extractDimensionValues({
        context: { device: "mobile", market: "US", category_id: "Digital", intent_types: ["Target_Finding"] },
      }),
    ).toEqual({
      device: "mobile",
      market: "us",
      category_l1: "digital",
      intent_type: "target_finding",
    });
    expect(
      extractDimensionValues({ props: { device: "tablet", market: "cn", category_id: "Apparel" } }),
    ).toEqual({
      device: "tablet",
      market: "cn",
      category_l1: "apparel",
      intent_type: UNKNOWN_DIMENSION_VALUE,
    });
    expect(
      extractDimensionValues({ context: { device: "console" }, props: { market: 42 } }),
    ).toEqual({
      device: UNKNOWN_DIMENSION_VALUE,
      market: UNKNOWN_DIMENSION_VALUE,
      category_l1: UNKNOWN_DIMENSION_VALUE,
      intent_type: UNKNOWN_DIMENSION_VALUE,
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @trafficlab/core test test/dimensions.test.ts`
Expected: FAIL with `Cannot find module .../query/identity` or `.../dimensions`.

- [ ] **Step 3: Implement identity, registry, extraction**

Use Web Crypto (global `crypto.subtle`), not `node:crypto`. Keep the contract file untouched. Add the package exports.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @trafficlab/core test test/dimensions.test.ts`
Expected: PASS (all eight vectors).
Run: `pnpm test:contracts`
Expected: PASS (87/87; contracts unchanged).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/query/identity.ts packages/core/src/dimensions packages/core/src/ports.ts packages/core/test/dimensions.test.ts packages/core/package.json
git commit -m "feat(core): port query identity and extract dimension values"
```

---

### Task 3: Dimension sets and rollup facts schema + migration

**Files:**
- Modify: `packages/core/src/db/schema.ts`
- Create: `packages/core/drizzle/0012_*.sql` (generated by drizzle-kit)
- Modify: `packages/core/drizzle/meta/*` (generated)
- Modify: `packages/core/test/db-port.test.ts` (21 → 23 business tables)
- Test: `packages/core/test/dimensions-db.test.ts`

**Interfaces:**
- Add to `schema.ts`:
  ```ts
  export const dimensionSets = sqliteTable(
    "dimension_sets",
    {
      id: text("id").primaryKey(),
      dimensionsJson: text("dimensions_json").notNull(),
      device: text("device").notNull(),
      market: text("market").notNull(),
      categoryL1: text("category_l1").notNull(),
      intentType: text("intent_type").notNull(),
      createdAt: createdAt(),
    },
    (t) => [
      index("dimension_sets_device_idx").on(t.device),
      index("dimension_sets_market_idx").on(t.market),
      index("dimension_sets_category_l1_idx").on(t.categoryL1),
      index("dimension_sets_intent_type_idx").on(t.intentType),
    ],
  );

  export const rollupFacts = sqliteTable(
    "rollup_facts",
    {
      id: text("id").primaryKey(),
      experimentId: text("experiment_id").notNull().references(() => experiments.id),
      variantKey: text("variant_key").notNull(),
      metricId: text("metric_id").notNull().references(() => metricDefinitions.id),
      day: text("day").notNull(),
      source: text("source").notNull(),
      dimensionSetId: text("dimension_set_id").notNull().references(() => dimensionSets.id),
      numerator: real("numerator").notNull().default(0),
      denominator: real("denominator").notNull().default(0),
      sumSquares: real("sum_squares").notNull().default(0),
      eventCount: integer("event_count").notNull().default(0),
      exposureCount: integer("exposure_count").notNull().default(0),
      triggeredCount: integer("triggered_count").notNull().default(0),
    },
    (t) => [
      unique("rollup_facts_experiment_variant_metric_day_source_dimension_unique").on(
        t.experimentId,
        t.variantKey,
        t.metricId,
        t.day,
        t.source,
        t.dimensionSetId,
      ),
      index("rollup_facts_experiment_dimension_idx").on(
        t.experimentId,
        t.dimensionSetId,
        t.metricId,
        t.day,
      ),
    ],
  );
  ```
- Migration generated with:
  ```bash
  pnpm --filter @trafficlab/core exec drizzle-kit generate
  ```
  from `packages/core`; the generated file name is `0012_*.sql`. Do not edit `_journal.json` by hand.
- `db-port.test.ts` must expect 23 tables and include `dimension_sets` and `rollup_facts`.

- [ ] **Step 1: Write the failing test**

`packages/core/test/dimensions-db.test.ts`:
```ts
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { dimensionSets, rollupFacts } from "../src/db/schema";
import { openTestDb } from "./support/sqlite";

describe("dimension tables", () => {
  it("applies the migration and has the additive tables", async () => {
    const { db, close } = openTestDb();
    try {
      const names = (
        await db.allSql<{ name: string }>(
          sql`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('dimension_sets','rollup_facts') ORDER BY name`,
        )
      ).map((row) => row.name);
      expect(names).toEqual(["dimension_sets", "rollup_facts"]);
    } finally {
      close();
    }
  });

  it("dedupes a dimension set by id", async () => {
    const { db, close } = openTestDb();
    try {
      await db.insert(dimensionSets).values({
        id: "ds-1",
        dimensionsJson: "{}",
        device: "mobile",
        market: "us",
        categoryL1: "digital",
        intentType: "target_finding",
      });
      await expect(
        db.insert(dimensionSets).values({
          id: "ds-1",
          dimensionsJson: "{}",
          device: "mobile",
          market: "us",
          categoryL1: "digital",
          intentType: "target_finding",
        }),
      ).rejects.toThrow();
    } finally {
      close();
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @trafficlab/core test test/dimensions-db.test.ts`
Expected: FAIL because the tables do not exist.

- [ ] **Step 3: Add schema + generate migration**

Add the two tables to `schema.ts`, update `db-port.test.ts` to 23 tables, run drizzle-kit generate, and confirm the generated SQL contains `CREATE TABLE dimension_sets` and `CREATE TABLE rollup_facts` plus the unique/index definitions.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @trafficlab/core test test/dimensions-db.test.ts`
Expected: PASS.
Run: `pnpm --filter @trafficlab/core test test/db-port.test.ts`
Expected: PASS (23 tables).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/db/schema.ts packages/core/drizzle packages/core/test/db-port.test.ts packages/core/test/dimensions-db.test.ts
git commit -m "feat(core): add dimension sets and rollup facts schema"
```

---

### Task 4: Canonical dimension sets and rollup-fact writer

**Files:**
- Create: `packages/core/src/dimensions/sets.ts`
- Create: `packages/core/src/dimensions/facts.ts`
- Create: `packages/core/test/support/dimension-fixture.ts`
- Modify: `packages/core/src/dimensions/index.ts`
- Test: `packages/core/test/dimensions-facts.test.ts`

**Interfaces:**
- The shared test fixture `test/support/dimension-fixture.ts` produces:
  ```ts
  export interface DimensionFixture {
    tenantId: string;
    layerId: string;
    experimentId: string;
    metricId: string;
    controlKey: "control";
    treatmentKey: "treatment";
  }
  export async function seedDimensionFixture(db: Database): Promise<DimensionFixture>;
  ```
  It seeds a tenant, a layer, a running 50/50 experiment with control/treatment variants, one primary rate metric (`eventName: "click"`, `aggregation: "rate"`), and the experiment-metric attachment. It mirrors the FK seed in `packages/core/test/reports.test.ts`.
- Produces:
  ```ts
  export const ALL_DIMENSION_SET_ID = "__all__";
  export const ALL_DIMENSION_VALUES: DimensionValues; // every value is "__all__"
  export function canonicalDimensionJson(values: DimensionValues): string;
  export function dimensionSetId(values: DimensionValues): Promise<string>;
  export async function ensureAllDimensionSet(db: Database): Promise<void>;
  export async function ensureDimensionSets(
    db: Database,
    values: DimensionValues[],
  ): Promise<void>;

  export interface RollupFactContribution {
    experimentId: string;
    variantKey: string;
    metricId: string;
    day: string;
    source: string;
    dimensionSetId: string;
    numerator: number;
    denominator: number;
    sumSquares: number;
    eventCount: number;
    exposureCount: number;
    triggeredCount: number;
  }
  export const ROLLUP_FACTS_PER_STATEMENT = 7;
  export async function writeRollupFacts(
    db: Database,
    rows: RollupFactContribution[],
    mode: "add" | "overwrite",
  ): Promise<void>;
  ```
- `canonicalDimensionJson` sorts keys, JSON-stringifies the four values, and is stable. `dimensionSetId` is SHA-256 of the canonical JSON (Web Crypto), lowercase hex.
- `ensureAllDimensionSet` inserts the reserved `__all__` row once (`dimensionsJson: "{}"`, all four columns `"__all__"`); `ensureDimensionSets` inserts each unique id with `onConflictDoNothing`.
- `writeRollupFacts` chunks by `ROLLUP_FACTS_PER_STATEMENT` (7), `mode: "add"` uses `numerator + excluded.numerator` etc.; `mode: "overwrite"` uses `excluded.*` exactly like backfill.

- [ ] **Step 1: Write the failing test**

`packages/core/test/dimensions-facts.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { dimensionSets, rollupFacts } from "../src/db/schema";
import {
  ALL_DIMENSION_SET_ID,
  canonicalDimensionJson,
  dimensionSetId,
  ensureAllDimensionSet,
  ensureDimensionSets,
  ROLLUP_FACTS_PER_STATEMENT,
  writeRollupFacts,
} from "../src/dimensions";
import { openTestDb } from "./support/sqlite";
import { seedDimensionFixture } from "./support/dimension-fixture";

const values = { device: "mobile", market: "us", category_l1: "digital", intent_type: "target_finding" };

describe("dimension set identity", () => {
  it("is stable under key order and differs when a value differs", async () => {
    const reordered = { intent_type: "target_finding", category_l1: "digital", market: "us", device: "mobile" };
    expect(canonicalDimensionJson(values)).toBe(canonicalDimensionJson(reordered));
    await expect(dimensionSetId(values)).resolves.toBe(await dimensionSetId(reordered));
    await expect(dimensionSetId(values)).resolves.not.toBe(await dimensionSetId({ ...values, market: "cn" }));
    expect(ROLLUP_FACTS_PER_STATEMENT).toBe(7); // D1: 13 columns × 7 = 91 bound parameters
  });
});

describe("dimension set persistence and facts", () => {
  it("dedupes sets, ensures __all__, and writes additive/overwrite facts", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedDimensionFixture(db);
      await ensureAllDimensionSet(db);
      await ensureDimensionSets(db, [values, values]);
      const rows = await db.select().from(dimensionSets);
      expect(rows.filter((row) => row.id === ALL_DIMENSION_SET_ID)).toHaveLength(1);
      expect(rows.filter((row) => row.id !== ALL_DIMENSION_SET_ID)).toHaveLength(1);

      const set = rows.find((row) => row.id !== ALL_DIMENSION_SET_ID)!;
      const fact = {
        experimentId: fixture.experimentId,
        variantKey: fixture.controlKey,
        metricId: fixture.metricId,
        day: "2026-12-08",
        source: "ingest",
        dimensionSetId: set.id,
        numerator: 1,
        denominator: 1,
        sumSquares: 0,
        eventCount: 1,
        exposureCount: 1,
        triggeredCount: 0,
      };

      await writeRollupFacts(db, [fact], "add");
      await writeRollupFacts(db, [fact], "add");
      let facts = await db.select().from(rollupFacts).where(
        and(eq(rollupFacts.experimentId, fixture.experimentId), eq(rollupFacts.dimensionSetId, set.id)),
      );
      expect(facts).toHaveLength(1);
      expect(facts[0]!.numerator).toBe(2);
      expect(facts[0]!.eventCount).toBe(2);

      await writeRollupFacts(db, [{ ...fact, numerator: 5, eventCount: 5 }], "overwrite");
      facts = await db.select().from(rollupFacts).where(
        and(eq(rollupFacts.experimentId, fixture.experimentId), eq(rollupFacts.dimensionSetId, set.id)),
      );
      expect(facts[0]!.numerator).toBe(5);
      expect(facts[0]!.eventCount).toBe(5);
    } finally {
      close();
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @trafficlab/core test test/dimensions-facts.test.ts`
Expected: FAIL with `Cannot find module .../dimensions`.

- [ ] **Step 3: Implement sets/facts**

Use `crypto.subtle` for ids. Use `db.insert(dimensionSets).values(...).onConflictDoNothing()`. Use `db.insert(rollupFacts).values(chunk).onConflictDoUpdate(...)` with the unique target. Chunk size 7.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @trafficlab/core test test/dimensions-facts.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/dimensions packages/core/test/dimensions-facts.test.ts packages/core/test/support/dimension-fixture.ts
git commit -m "feat(core): persist canonical dimension sets and rollup facts"
```

---

### Task 5: Dual-write facts from event ingest and backfill

**Files:**
- Modify: `packages/core/src/ports.ts` (add `context?: EventContext`)
- Modify: `packages/core/src/actions/event.ts` (validate/accept `context`; backfill `__all__` facts)
- Modify: `packages/core/src/queues/event-ingest.ts` (extract dimensions; write dimension + `__all__` facts)
- Test: `packages/core/test/event-facts.test.ts`

**Interfaces:**
- Consumes: `extractDimensionValues`, `ensureAllDimensionSet`, `ensureDimensionSets`, `writeRollupFacts`, `ALL_DIMENSION_SET_ID`, `dimensionSetId`.
- `EventInput` gains `context?: EventContext`; `EventContext` was defined in `packages/core/src/ports.ts` by Task 2, so there is no runtime cycle.
- `validateEvent` accepts `context` only when it is a plain object; it rebuilds the known fields and passes `context` through. A non-object context is rejected with reason `invalid_context`. Existing rows without context are unchanged.
- In `processMessage`, for each event:
  1. resolve experiment/variant/day as today;
  2. extract the four dimension values once;
  3. compute the dimension-set id and collect the values for `ensureDimensionSets`;
  4. for every metric contribution, add the existing `rollups` contribution **and** a fact contribution for both `__all__` and the event's dimension set.
  Fact counters per contribution: `eventCount += 1`; `exposureCount += denominator > 0 ? 1 : 0`; `triggeredCount += context?.triggered === true ? 1 : 0`.
- `writeBackfillRollups` continues to write `rollups`; after it, `ensureAllDimensionSet` and `writeRollupFacts(..., "overwrite")` write only `__all__` facts with `eventCount: 0`, `exposureCount: 0`, `triggeredCount: 0`.
- Behavior freeze: the existing `rollups` writes, event dedup, webhook forwarding, and response shapes are unchanged.

- [ ] **Step 1: Write the failing test**

`packages/core/test/event-facts.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { rollupFacts, rollups } from "../src/db/schema";
import { handleEventIngestBatch } from "../src/queues/event-ingest";
import { openTestDb } from "./support/sqlite";
import { seedDimensionFixture } from "./support/dimension-fixture";

const config = { demoMode: false, secureCookies: false };

describe("event facts dual-write", () => {
  it("writes overall rollups and dimension facts, with __unknown__ for missing context", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedDimensionFixture(db);
      await handleEventIngestBatch(db, config, {
        messages: [
          {
            body: {
              events: [
                {
                  unit_id: "u-1",
                  experiment_id: fixture.experimentId,
                  variant_id: "treatment",
                  event_name: "click",
                  ts: Date.parse("2026-12-08T10:00:00Z"),
                  context: { device: "mobile", market: "US", category_id: "Digital", intent_types: ["target_finding"] },
                },
                {
                  unit_id: "u-2",
                  experiment_id: fixture.experimentId,
                  variant_id: "control",
                  event_name: "click",
                  ts: Date.parse("2026-12-08T10:00:01Z"),
                },
              ],
            },
          },
        ],
      });

      const overall = await db.select().from(rollups)
        .where(eq(rollups.experimentId, fixture.experimentId));
      expect(overall).toHaveLength(2); // one per variant/metric contribution
      const facts = await db.select().from(rollupFacts)
        .where(eq(rollupFacts.experimentId, fixture.experimentId));
      // __all__ + dimension set for treatment, __all__ + __unknown__ set for control.
      expect(facts).toHaveLength(4);
      expect(facts.some((row) => row.dimensionSetId === "__all__")).toBe(true);
      expect(facts.some((row) => row.dimensionSetId !== "__all__")).toBe(true);
    } finally {
      close();
    }
  });
});
```
Adjust exact counts to the seeded metrics; the plan pins one rate metric so each event yields one metric contribution per fact set.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @trafficlab/core test test/event-facts.test.ts`
Expected: FAIL because `context`/facts are not wired.

- [ ] **Step 3: Implement dual-write and backfill facts**

Keep the existing contribution map for `rollups`; add a parallel fact map. Write facts after rollups. Do not change the event API response. Update `EventInput` and validation.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @trafficlab/core test test/event-facts.test.ts`
Expected: PASS.
Run: `pnpm --filter worker test test/event-ingest.test.ts`
Expected: PASS (existing 491 worker tests are the behavior regression net).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/ports.ts packages/core/src/actions/event.ts packages/core/src/queues/event-ingest.ts packages/core/test/event-facts.test.ts
git commit -m "feat(core): dual-write dimension facts from ingest and backfill"
```

---

### Task 6: Slice query engine with per-slice SRM, CI, and data quality

**Files:**
- Create: `packages/core/src/reports/slices.ts`
- Modify: `packages/core/package.json` (export `./reports/slices`)
- Test: `packages/core/test/slices.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type SliceDimension = ActiveDimension;
  export interface SliceMetricComparison {
    metric_id: string;
    name: string;
    aggregation: MetricAggregation;
    direction: MetricDirection;
    is_primary: boolean;
    is_guardrail: boolean;
    control_value: number | null;
    variant_value: number | null;
    uplift_abs: number | null;
    uplift_rel: number | null;
    p_value: number | null;
    ci_low: number | null;
    ci_high: number | null;
    significant: boolean;
  }
  export interface SliceVariantResult {
    variant_key: string;
    is_control: boolean;
    n: number;
    metrics: SliceMetricComparison[];
  }
  export type SliceStatus = "ok" | "insufficient_data" | "srm_breached";
  export interface SliceValueResult {
    value: string;
    n: number;
    variants: SliceVariantResult[];
    srm: SrmResult;
    status: SliceStatus;
    insufficient_reasons: string[];
  }
  export interface SliceDataQuality {
    dimension: SliceDimension;
    total_events: number;
    unknown_events: number;
    missing_dimension_rate: number | null;
    coverage: { status: "unknown"; reason: "context_sampling_not_configured" };
    backfill_facts_excluded: number;
  }
  export interface SliceReport {
    experiment_id: string;
    dimension: SliceDimension;
    day_range: { start: string | null; end: string | null };
    values: SliceValueResult[];
    data_quality: SliceDataQuality;
    computed_at: string;
  }
  export interface SliceOptions {
    metricIds?: string[];
    dayStart?: string;
    dayEnd?: string;
    includeUnknown?: boolean; // default true
    limit?: number; // default 50, max 100
  }
  export async function computeSlices(
    db: Database,
    experimentId: string,
    dimension: SliceDimension,
    options?: SliceOptions,
  ): Promise<SliceReport>;
  ```
- The `seedSliceFixture(db)` helper seeds one experiment with the `seedDimensionFixture` FKs and these facts for the single primary rate metric on `2026-12-08`, source `ingest`:
  - `device=mobile`: control exposure 400 / numerator 80; treatment exposure 180 / numerator 45 (a 50/50 experiment with observed 400 vs 180 → per-slice SRM breach).
  - `device=tablet`: control 10 / 1; treatment 10 / 1 (20 total → small sample).
  - `device=__unknown__`: control 100 / 20; treatment 100 / 20 (200 total).
  - One `__all__` fact with `source="batch-1"`, `numerator=500`, `denominator=1000`, `eventCount=0` (backfill exclusion).
  Total dimension-fact events = 800; unknown = 200 → missing rate `0.25`.
- Query facts joined with `dimensionSets`, filtered to `rollupFacts.experimentId = experimentId`, `dimensionSets.id != ALL_DIMENSION_SET_ID`, optional day range, optional metric ids. Group by the dimension column + variant + metric. Sum numerator/denominator/sumSquares/eventCount/exposureCount/triggeredCount.
- Build `MetricSample` per variant/metric; use `metricValue` from `../reports/data` and `compareMetric` from `../reports/metrics`.
- `n` per variant = sum `exposureCount`; total slice `n` = sum of variant n.
- Per-slice SRM: reuse `computeSrm(experiment variants, rangeStart, rangeEnd, unallocated, observedExposurePerVariant)`.
- Status:
  - `srm_breached` if `srm.breached`;
  - else `insufficient_data` if total n < 2, any arm n < 30, or no primary metric;
  - else `ok`.
  `insufficient_reasons` contains stable codes: `no_data`, `srm_breached`, `small_sample`, `no_primary_metric`.
- `significant` is `false` when status is not `ok`; raw p/CI remain returned for transparency.
- `data_quality.total_events` = sum `eventCount` over dimension facts (excluding `__all__`); `unknown_events` = sum where the requested dimension is `__unknown__`; `missing_dimension_rate` = unknown/total or null when total=0; `coverage` is always `{ status: "unknown", reason: "context_sampling_not_configured" }` in Phase 1; `backfill_facts_excluded` = number of `__all__` facts whose source is not `"ingest"`.
- Value ordering: sort by total n descending; apply `limit`; if `includeUnknown` and `__unknown__` is not in the top `limit`, append it. Unknown is included by default.

- [ ] **Step 1: Write the failing test**

`packages/core/test/slices.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { computeSlices } from "../src/reports/slices";
import { openTestDb } from "./support/sqlite";
import { seedSliceFixture } from "./support/slice-fixture"; // seed experiment, metrics, variants, sets, facts

describe("computeSlices", () => {
  it("returns per-value uplift, CI, n, per-slice SRM, and unknown data quality", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedSliceFixture(db);
      const report = await computeSlices(db, fixture.experimentId, "device");
      expect(report.values.map((row) => row.value)).toEqual(["mobile", "__unknown__", "tablet"]);
      const mobile = report.values.find((row) => row.value === "mobile")!;
      expect(mobile.n).toBe(580);
      expect(mobile.status).toBe("srm_breached");
      expect(mobile.srm.available).toBe(true);
      expect(mobile.srm.breached).toBe(true);
      expect(mobile.variants.find((variant) => variant.is_control)!.metrics[0]!.ci_low).not.toBeNull();
      expect(mobile.variants.flatMap((variant) => variant.metrics).every((metric) => !metric.significant)).toBe(true);
      expect(report.data_quality.dimension).toBe("device");
      expect(report.data_quality.total_events).toBe(800);
      expect(report.data_quality.unknown_events).toBe(200);
      expect(report.data_quality.coverage).toEqual({
        status: "unknown",
        reason: "context_sampling_not_configured",
      });
      expect(report.data_quality.missing_dimension_rate).toBeCloseTo(0.25, 10);
      expect(report.data_quality.backfill_facts_excluded).toBe(1);
    } finally {
      close();
    }
  });

  it("marks a small slice as insufficient_data and never significant", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedSliceFixture(db);
      const report = await computeSlices(db, fixture.experimentId, "device");
      const tablet = report.values.find((row) => row.value === "tablet")!;
      expect(tablet.n).toBe(20);
      expect(tablet.status).toBe("insufficient_data");
      expect(tablet.insufficient_reasons).toContain("small_sample");
      expect(tablet.variants.flatMap((variant) => variant.metrics).every((metric) => !metric.significant)).toBe(true);
    } finally {
      close();
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @trafficlab/core test test/slices.test.ts`
Expected: FAIL with `Cannot find module .../reports/slices`.

- [ ] **Step 3: Implement `computeSlices`**

Load the experiment, variants, and attached metrics once. Use a dynamic column map for the four dimensions. Reuse `computeSrm`, `metricValue`, `compareMetric`, `uplift`. Do not read `rollups` for slices and do not include `__all__` facts.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @trafficlab/core test test/slices.test.ts`
Expected: PASS.
Run: `pnpm --filter @trafficlab/core test test/reports.test.ts`
Expected: PASS (overall unchanged).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/reports/slices.ts packages/core/package.json packages/core/test/slices.test.ts packages/core/test/support/slice-fixture.ts
git commit -m "feat(core): compute dimension slices with SRM and data quality"
```

---

### Task 7: `report.slices` action and API registration

**Files:**
- Create: `packages/core/src/actions/report-slices.ts`
- Modify: `packages/core/src/actions/report.ts` (export the existing `reportReadPermission` as `export const reportReadPermission`)
- Modify: `packages/core/src/actions/index.ts` (register the action)
- Test: `packages/core/test/report-slices-action.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const reportSlices = defineAction<
    { experiment_id: string; dimension: SliceDimension; metric_ids?: string[]; day_start?: string; day_end?: string; include_unknown?: boolean; limit?: number },
    SliceReport
  >({ name: "report.slices", ... });
  ```
- Input schema:
  - `experiment_id`: `z.string().min(1)`
  - `dimension`: `z.enum(ACTIVE_DIMENSIONS)`
  - `metric_ids`: `z.array(z.string().min(1)).max(20).optional()`
  - `day_start`/`day_end`: `z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()`
  - `include_unknown`: `z.boolean().default(true)`
  - `limit`: `z.number().int().min(1).max(100).default(50)`
- Permission: every authenticated tenant member (`tenant_admin|experimenter|viewer`), same as `report.get`.
- Handler: resolve the experiment inside `ctx.actor.tenantId`; 404 for unknown/cross-tenant; call `computeSlices`; return the report.
- Audit: `{ entity: "report", mode: "summary" }`; trust default `auto`.
- Register in `actions/index.ts` next to `reportGet`/`reportExport`.

- [ ] **Step 1: Write the failing test**

`packages/core/test/report-slices-action.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { openTestDb } from "./support/sqlite";
import { seedSliceFixture } from "./support/slice-fixture";

const noopQueue = { async send() {}, async sendBatch() {} };
const noopSessions = { async get() { return null; }, async put() {}, async delete() {} };
const config = { demoMode: false, secureCookies: false };

function viewer(tenantId: string): Actor {
  return { type: "user", userId: "u-viewer", tenantId, role: "viewer", authMethod: "session" };
}

describe("report.slices", () => {
  it("is readable by a viewer and scoped to the tenant", async () => {
    const { db, close } = openTestDb();
    try {
      const fixture = await seedSliceFixture(db);
      const base = { db, sessions: noopSessions, eventsQueue: noopQueue, passwords: { async hash() { return ""; }, async verify() { return false; } }, config };
      const result = await dispatchAction(base, viewer(fixture.tenantId), "report.slices", {
        experiment_id: fixture.experimentId,
        dimension: "device",
      });
      expect(result.experiment_id).toBe(fixture.experimentId);
      await expect(
        dispatchAction(base, viewer("other-tenant"), "report.slices", {
          experiment_id: fixture.experimentId,
          dimension: "device",
        }),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
    } finally {
      close();
    }
  });

  it("rejects an unknown dimension as invalid_params", async () => {
    // dispatch with dimension: "query" -> 400 invalid_params
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @trafficlab/core test test/report-slices-action.test.ts`
Expected: FAIL because the action is not registered.

- [ ] **Step 3: Implement and register the action**

Reuse the report read permission; do not duplicate the tenant query if a small exported helper is cleaner. Keep the action catalog additive.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @trafficlab/core test test/report-slices-action.test.ts`
Expected: PASS.
Run: `pnpm --filter @trafficlab/core test`
Expected: PASS (all core tests).

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/actions/report-slices.ts packages/core/src/actions/report.ts packages/core/src/actions/index.ts packages/core/test/report-slices-action.test.ts
git commit -m "feat(core): expose report.slices action"
```

---

### Task 8: Web Slice explorer

**Files:**
- Create: `packages/web/src/components/SliceExplorer.vue`
- Create: `packages/web/src/utils/slice-types.ts` (local response types matching `SliceReport`; web does not depend on `@trafficlab/core`)
- Create: `packages/web/src/utils/slice-format.ts`
- Create: `packages/web/src/utils/slice-format.test.ts`
- Modify: `packages/web/src/pages/ExperimentDetailPage.vue` (render the component after the guardrails section, inside the report card)
- Modify: `packages/web/src/pages/ExperimentDetailPage.test.ts` (source-level integration assertion)
- Modify: `packages/web/src/locales/zh-CN.ts` (add `page.sliceExplorer`)

**Interfaces:**
- `slice-types.ts` mirrors the core response shape locally: `SliceStatus`, `SliceMetricComparison`, `SliceVariantResult`, `SliceValueResult`, `SliceDataQuality`, `SliceReport`.
- `SliceExplorer.vue` props:
  ```ts
  { experimentId: string; primaryMetricId: string | null }
  ```
- It loads `report.slices` for the selected dimension with:
  ```ts
  api<SliceReport>("/api/actions/report.slices", {
    method: "POST",
    body: JSON.stringify({
      experiment_id: props.experimentId,
      dimension: dimension.value,
      metric_ids: props.primaryMetricId ? [props.primaryMetricId] : undefined,
    }),
  })
  ```
- Dimension select: `device`, `market`, `category_l1`, `intent_type`; labels from `page.sliceExplorer.dimensions.*`. Reload on change; guard stale responses with a sequence counter.
- Table columns: value, n, control, variant, uplift, 95% CI, p, status. Show `—` for nulls. Status badges: `ok` → neutral/success, `insufficient_data` → warning, `srm_breached` → danger.
- Data-quality row: missing dimension rate (or `—`), coverage `unknown`, backfill excluded count. Use `UiBadge`/`UiTable`/`UiSelect`/`UiCard`.
- `slice-format.ts` pure helpers:
  ```ts
  export function formatMissingRate(value: number | null): string;
  export function formatCi(low: number | null, high: number | null): string;
  export function sliceStatusLabelKey(status: "ok" | "insufficient_data" | "srm_breached"): string;
  ```
  `formatMissingRate(null)` → `"—"`; `formatCi(null, null)` → `"—"`; CI formats as `[low, high]` with 4 significant digits.
- Page integration: import the component; render
  ```vue
  <SliceExplorer :experiment-id="experiment.id" :primary-metric-id="report.primary_metric_id" />
  ```
  immediately after the guardrails `</section>` and before the conclusion block, inside the existing report card.
- Locale keys under `page.sliceExplorer`: `title`, `description`, `dimension`, `dimensions.device/market/category_l1/intent_type`, `empty`, `loading`, `error`, `value`, `n`, `control`, `variant`, `uplift`, `ci`, `pValue`, `status`, `statuses.ok/insufficient_data/srm_breached`, `missingDimension`, `coverageUnknown`, `backfillExcluded`, `unknownValue`.

- [ ] **Step 1: Write the failing test**

`packages/web/src/utils/slice-format.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { formatCi, formatMissingRate, sliceStatusLabelKey } from "./slice-format";

describe("slice formatting", () => {
  it("formats missing rates and confidence intervals", () => {
    expect(formatMissingRate(null)).toBe("—");
    expect(formatMissingRate(0.125)).toBe("12.5%");
    expect(formatCi(null, null)).toBe("—");
    expect(formatCi(0.1, 0.3)).toBe("[0.1000, 0.3000]");
  });

  it("maps slice statuses to locale keys", () => {
    expect(sliceStatusLabelKey("ok")).toBe("page.sliceExplorer.statuses.ok");
    expect(sliceStatusLabelKey("insufficient_data")).toBe("page.sliceExplorer.statuses.insufficient_data");
    expect(sliceStatusLabelKey("srm_breached")).toBe("page.sliceExplorer.statuses.srm_breached");
  });
});
```
Also add a source-level assertion in `ExperimentDetailPage.test.ts` that the page imports `SliceExplorer` and renders `:experiment-id="experiment.id"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter web test src/utils/slice-format.test.ts`
Expected: FAIL with `Cannot find module ./slice-format`.

- [ ] **Step 3: Implement the helper, component, page integration, and locale**

Keep the existing report layout; the new component is one additional section. Do not restructure the page. Use the existing `api` helper and UI primitives.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter web test`
Expected: PASS.
Run: `pnpm --filter web build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/web/src/components/SliceExplorer.vue packages/web/src/utils/slice-types.ts packages/web/src/utils/slice-format.ts packages/web/src/utils/slice-format.test.ts packages/web/src/pages/ExperimentDetailPage.vue packages/web/src/pages/ExperimentDetailPage.test.ts packages/web/src/locales/zh-CN.ts
git commit -m "feat(web): add report slice explorer"
```

---

### Task 9: Index verification, docs, and Phase 1 exit checks

**Files:**
- Create: `packages/core/test/slices-index.test.ts`
- Modify: `README.md` (feature matrix/Phase 1 row and a short methodology note)
- Modify: `contracts/search/README.md` (note that Phase 1 implements the dimensional contract in `packages/core`; the Phase 0 contracts remain the source of shapes)
- Test: `packages/core/test/slices-index.test.ts`

**Interfaces:**
- No new runtime exports. The test asserts the physical query path is indexed; the README documents the Phase 1 scope and the `coverage: unknown` limitation.

- [ ] **Step 1: Write the failing test**

`packages/core/test/slices-index.test.ts`:
```ts
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { openTestDb } from "./support/sqlite";

describe("slice query indexes", () => {
  it("has the composite fact index and the dimension lookup indexes", async () => {
    const { db, close } = openTestDb();
    try {
      const names = (
        await db.allSql<{ name: string }>(
          sql`SELECT name FROM sqlite_master WHERE type='index' AND name IN ('rollup_facts_experiment_dimension_idx','dimension_sets_device_idx','dimension_sets_market_idx','dimension_sets_category_l1_idx','dimension_sets_intent_type_idx') ORDER BY name`,
        )
      ).map((row) => row.name);
      expect(names).toEqual([
        "dimension_sets_category_l1_idx",
        "dimension_sets_device_idx",
        "dimension_sets_intent_type_idx",
        "dimension_sets_market_idx",
        "rollup_facts_experiment_dimension_idx",
      ]);
    } finally {
      close();
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @trafficlab/core test test/slices-index.test.ts`
Expected: FAIL before the indexes exist (or PASS if Task 3 already added them; in that case keep the test as the pin and proceed).

- [ ] **Step 3: Write docs and exit notes**

README: add a Phase 1 row/paragraph covering `dimension_sets` + `rollup_facts`, the four active dimensions, `report.slices`, per-slice SRM/CI, and the explicit limitations: overall still reads `rollups`; backfill data is overall-only; coverage is `unknown` until context sampling (Phase 2); unit-level SRM is Phase 3. Contracts README: state that Phase 1 implements the dimensional contract in core and the Phase 0 files remain the authority for shapes.

- [ ] **Step 4: Run the Phase 1 exit checks**

Run:
```bash
pnpm --filter @trafficlab/core test
pnpm --filter worker test
pnpm --filter web test
pnpm --filter web build
pnpm --filter @trafficlab/core exec tsc --noEmit
pnpm --filter worker exec tsc --noEmit
pnpm test:contracts
pnpm check:core-boundary
```
Expected: all pass; core boundary reports no violations; contract suite remains 87/87. Record the exact counts in the final report.

- [ ] **Step 5: Commit**

```bash
git add packages/core/test/slices-index.test.ts README.md contracts/search/README.md
git commit -m "docs: document dimensional measurement and pin slice indexes"
```

---

## Self-Review

**Spec coverage (Phase 1):**
- `dimension_sets` + `rollup_facts` (`__all__`) — Tasks 3–5.
- Event context parsing and dimension validation — Tasks 2, 5.
- Slice query API, per-slice SRM, n/CI — Tasks 1, 6, 7.
- Report Slice explorer (device/market/category/intent) — Task 8.
- Data quality badge (missing dimension/coverage) — Tasks 6, 8.
- Overall numbers unchanged — Tasks 5, 6, 9 (regression tests and rollups-of-record).
- Old experiments no regression — existing `report.get` path untouched; worker/core suites in Task 9.

**Deliberate Phase 1 limits:** query_set/frequency dimensions and targeting are Phase 2; unit-level SRM, CUPED, cluster-robust SE, power/MDE, and context-sampling coverage are Phase 3; QJ relevance is Phase 2. `coverage` is explicitly `unknown`, never `0`.

**Type consistency:** `ActiveDimension` is the only slice-dimension enum; `DimensionValues` is the only tuple shape; `MetricSample`/`compareMetric` are shared by `computeReport` and `computeSlices`; `SliceReport` fields are consumed unchanged by the web component; `report.slices` and `report.get` share the viewer permission.

**Review Focus tests:**
- Overall drift — `reports.test.ts` + `slices.test.ts` overall comparison.
- Dimension identity — `dimensions-facts.test.ts`.
- Underpowered/SRM — `slices.test.ts` status/significance cases.
- Backfill contamination — `event-facts.test.ts` and `slices.test.ts` `backfill_facts_excluded`.
- D1 query shape — `slices-index.test.ts`, chunk size 7 in `facts.ts`.
