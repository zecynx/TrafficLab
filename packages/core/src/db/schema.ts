import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * Unix-seconds timestamp with a DB-side default, matching the QueryJudge
 * `createdAt()` pattern (timestamp mode + `unixepoch()` default).
 */
function createdAt() {
  return integer("created_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`);
}

export const tenants = sqliteTable("tenants", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  status: text("status", { enum: ["active", "disabled"] }).notNull().default("active"),
  /**
   * Bumped on password reset/change and disable so every existing session
   * cookie is rejected on its next request. API tokens ignore this counter.
   */
  sessionVersion: integer("session_version").notNull().default(0),
  createdAt: createdAt(),
});

export type MembershipRole = "tenant_admin" | "experimenter" | "viewer";

export const memberships = sqliteTable(
  "memberships",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id),
    tenantId: text("tenant_id").notNull().references(() => tenants.id),
    role: text("role", { enum: ["tenant_admin", "experimenter", "viewer"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("memberships_user_tenant_idx").on(t.userId, t.tenantId)],
);

export const setupState = sqliteTable("setup_state", {
  id: text("id").primaryKey(),
  createdAt: createdAt(),
});

export const apiTokens = sqliteTable("api_tokens", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  userId: text("user_id").notNull(),
  name: text("name").notNull(),
  prefix: text("prefix").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: createdAt(),
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  revokedAt: integer("revoked_at", { mode: "timestamp" }),
});

// Audit rows intentionally have no foreign keys: they must survive deletion of
// the tenant/user/entity they reference.
export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id"), // null = system action
    action: text("action").notNull(), // "token.create"
    entity: text("entity").notNull(),
    entityId: text("entity_id"),
    detail: text("detail"), // JSON, redacted; null in summary mode
    createdAt: createdAt(),
  },
  (t) => [index("audit_logs_tenant_id_created_at_idx").on(t.tenantId, t.createdAt)],
);

const experimentStatusValues = [
  "draft",
  "running",
  "paused",
  "concluded",
  "archived",
] as const;

export type ExperimentStatus = (typeof experimentStatusValues)[number];

const unallocatedModeValues = ["control", "none"] as const;

export type UnallocatedMode = (typeof unallocatedModeValues)[number];

/**
 * An experimental layer owns a `[0, 10000)` bucket space. `salt` is a 16-char
 * lowercase hex value generated when the layer is created; every experiment in
 * the layer hashes against the same salt.
 */
export const layers = sqliteTable(
  "layers",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    salt: text("salt").notNull(), // 16 hex
    /**
     * Optimistic-concurrency counter for allocation writes. Every commit that
     * changes the occupied range map increments it; allocators read it before
     * the occupancy snapshot and only write when it is unchanged.
     */
    allocationVersion: integer("allocation_version").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [unique("layers_tenant_id_name_unique").on(t.tenantId, t.name)],
);

export const experiments = sqliteTable("experiments", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  layerId: text("layer_id").notNull().references(() => layers.id),
  name: text("name").notNull(),
  status: text("status", { enum: experimentStatusValues })
    .notNull()
    .default("draft"),
  rangeStart: integer("range_start").notNull(),
  rangeEnd: integer("range_end").notNull(),
  unallocated: text("unallocated", { enum: unallocatedModeValues })
    .notNull()
    .default("control"),
  decision: text("decision", { mode: "json" }), // JSON, set on conclude
  createdBy: text("created_by").notNull(),
  createdAt: createdAt(),
});

export const variants = sqliteTable(
  "variants",
  {
    id: text("id").primaryKey(),
    experimentId: text("experiment_id").notNull().references(() => experiments.id),
    key: text("key").notNull(),
    name: text("name").notNull(),
    payload: text("payload", { mode: "json" }).notNull(),
    subStart: integer("sub_start").notNull(),
    subEnd: integer("sub_end").notNull(),
    isControl: integer("is_control", { mode: "boolean" }).notNull().default(false),
  },
  // Exactly one control variant per experiment. SQLite partial unique index so
  // any number of non-control variants may share an experiment.
  (t) => [
    uniqueIndex("variants_one_control_idx")
      .on(t.experimentId)
      .where(sql`${t.isControl} = true`),
  ],
);

export const configVersions = sqliteTable(
  "config_versions",
  {
    id: text("id").primaryKey(),
    experimentId: text("experiment_id").notNull().references(() => experiments.id),
    version: integer("version").notNull(),
    changeSummary: text("change_summary").notNull(),
    // Full `{ experiment, variants }` JSON snapshot at this version.
    snapshot: text("snapshot", { mode: "json" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("config_versions_experiment_id_version_idx").on(
      t.experimentId,
      t.version,
    ),
  ],
);

const metricAggregationValues = ["rate", "count", "mean"] as const;

export type MetricAggregation = (typeof metricAggregationValues)[number];

const metricDirectionValues = ["higher_better", "lower_better"] as const;

export type MetricDirection = (typeof metricDirectionValues)[number];

/**
 * A metric is a named aggregation over raw product events. `rate` metrics use
 * `denominatorEvent`; `mean` metrics read the numeric field named by
 * `valuePath`; `count` metrics count matching events.
 */
export const metricDefinitions = sqliteTable(
  "metric_definitions",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    eventName: text("event_name").notNull(),
    aggregation: text("aggregation", { enum: metricAggregationValues }).notNull(),
    denominatorEvent: text("denominator_event"),
    valuePath: text("value_path"),
    direction: text("direction", { enum: metricDirectionValues }).notNull(),
    isGuardrail: integer("is_guardrail", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: createdAt(),
  },
  (t) => [unique("metric_definitions_tenant_id_name_unique").on(t.tenantId, t.name)],
);

export const experimentMetrics = sqliteTable(
  "experiment_metrics",
  {
    id: text("id").primaryKey(),
    experimentId: text("experiment_id").notNull().references(() => experiments.id),
    metricId: text("metric_id").notNull().references(() => metricDefinitions.id),
    isPrimary: integer("is_primary", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    unique("experiment_metrics_experiment_id_metric_id_unique").on(
      t.experimentId,
      t.metricId,
    ),
    // Exactly one primary metric per experiment. SQLite partial unique index so
    // any number of guardrail/secondary metrics may share an experiment.
    uniqueIndex("exp_metrics_one_primary_idx")
      .on(t.experimentId)
      .where(sql`${t.isPrimary} = true`),
  ],
);

/**
 * Pre-aggregated metric values per experiment/variant/metric/day/source. Rows
 * are upserted by the pipeline, so the full row key is unique and the two
 * counters are REAL accumulators.
 */
export const rollups = sqliteTable(
  "rollups",
  {
    id: text("id").primaryKey(),
    experimentId: text("experiment_id").notNull().references(() => experiments.id),
    variantKey: text("variant_key").notNull(),
    metricId: text("metric_id").notNull().references(() => metricDefinitions.id),
    day: text("day").notNull(),
    source: text("source").notNull(),
    numerator: real("numerator").notNull().default(0),
    denominator: real("denominator").notNull().default(0),
    /**
     * Sum of squared numeric values for `mean` metrics (x² accumulated
     * alongside the numerator). Rate/count rows keep 0. Old rows predating
     * this accumulator stay 0, which makes their mean significance
     * untestable rather than fabricated.
     */
    sumSquares: real("sum_squares").notNull().default(0),
  },
  (t) => [
    unique("rollups_experiment_variant_metric_day_source_unique").on(
      t.experimentId,
      t.variantKey,
      t.metricId,
      t.day,
      t.source,
    ),
  ],
);

/**
 * Normalized dimension tuple for a slice of rollup facts. `dimensionsJson`
 * holds the canonical map; the fixed columns are its indexed projections.
 */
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

/**
 * Additive dimensional facts beside `rollups`. Each row is one
 * experiment/variant/metric/day/source/dimension-set slice; ingest upserts on
 * that full key. `rollups` remains the report of record.
 */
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

// Event ids already ingested by the pipeline; the primary key makes duplicate
// delivery a catchable constraint violation instead of double-counting.
export const eventDedup = sqliteTable("event_dedup", {
  eventId: text("event_id").primaryKey(),
  createdAt: createdAt(),
});

// One webhook endpoint per tenant for event export.
export const eventWebhooks = sqliteTable("event_webhooks", {
  tenantId: text("tenant_id").primaryKey(),
  url: text("url").notNull(),
  createdAt: createdAt(),
});

/**
 * Computed report snapshot per experiment. `payload` holds the stored
 * `ReportPayload` (stats/summary only); the live `qj`/`sb` sister blocks are
 * assembled in `report.get` and never snapshotted. `alerts` holds the compact
 * list-marker subset so the experiments list can show warning badges without
 * parsing a full report.
 */
export const reportSnapshots = sqliteTable(
  "report_snapshots",
  {
    id: text("id").primaryKey(),
    experimentId: text("experiment_id").notNull().references(() => experiments.id),
    computedAt: integer("computed_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    payload: text("payload", { mode: "json" }).notNull(),
    alerts: text("alerts", { mode: "json" }).notNull(),
  },
  (t) => [
    // v1 keeps exactly one snapshot per experiment; the unique index makes the
    // refresh upsert airtight instead of relying on the delete+insert batch.
    uniqueIndex("report_snapshots_experiment_id_unique").on(t.experimentId),
    index("report_snapshots_experiment_id_computed_at_idx").on(
      t.experimentId,
      t.computedAt,
    ),
  ],
);

const trustModeValues = ["auto", "confirm"] as const;

export type TrustMode = (typeof trustModeValues)[number];

/**
 * Per-tenant trust policy overrides for system-agent actions. Absent rows fall
 * back to the pinned default map; the primary key makes one mode per action.
 */
export const trustPolicies = sqliteTable(
  "trust_policies",
  {
    tenantId: text("tenant_id").notNull(),
    action: text("action").notNull(),
    mode: text("mode", { enum: trustModeValues }).notNull().default("auto"),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.action] })],
);

const linkTypeValues = ["queryjudge", "caseloop"] as const;

export type LinkType = (typeof linkTypeValues)[number];

/**
 * Sister-project connection per tenant (QueryJudge / CaseLoop). `endpoint` is
 * the base URL of the remote instance; `tokenCiphertext` holds the token
 * encrypted with `encryptCredential` (`enc:v1:...`), never plaintext. It is
 * nullable so a link can be registered before a token is provisioned.
 */
export const linkConfigs = sqliteTable("link_configs", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  type: text("type", { enum: linkTypeValues }).notNull(),
  name: text("name").notNull(),
  endpoint: text("endpoint").notNull(),
  tokenCiphertext: text("token_ciphertext"),
  createdAt: createdAt(),
});

/**
 * Per-experiment sister-project configuration. At most one row per experiment;
 * `linkId` binds the QueryJudge link used for launches (null while disabled or
 * before a QueryJudge link is registered) and is what makes `link.delete`'s
 * `link_in_use` guard see the reference. CSVs are stored verbatim.
 */
export const experimentLinks = sqliteTable(
  "experiment_links",
  {
    experimentId: text("experiment_id")
      .primaryKey()
      .references(() => experiments.id, { onDelete: "cascade" }),
    linkId: text("link_id").references(() => linkConfigs.id),
    qjEnabled: integer("qj_enabled", { mode: "boolean" }).notNull().default(false),
    qjQueriesCsv: text("qj_queries_csv"),
    sbEnabled: integer("sb_enabled", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("experiment_links_link_id_idx").on(t.linkId)],
);

/**
 * QueryJudge result CSV for one variant. The shared queries CSV lives on the
 * experiment link row; each variant supplies its own ranked-products results.
 */
export const variantQjData = sqliteTable(
  "variant_qj_data",
  {
    experimentId: text("experiment_id")
      .notNull()
      .references(() => experiments.id, { onDelete: "cascade" }),
    variantKey: text("variant_key").notNull(),
    resultsCsv: text("results_csv").notNull(),
  },
  (t) => [primaryKey({ columns: [t.experimentId, t.variantKey] })],
);

const qjRoundStatusValues = ["creating", "rating", "done", "failed"] as const;

export type QjRoundStatus = (typeof qjRoundStatusValues)[number];

/**
 * One QueryJudge round per experiment variant per launch batch. `creating`
 * covers the window between inserting the row and QJ confirming the round is
 * rating; `done`/`failed` are terminal (a later `link.qjLaunch` only treats
 * `creating`/`rating` as blocking). `qjRoundId`/`qjProjectId` stay nullable
 * because a round-creation failure is still recorded as a failed row.
 */
export const qjRounds = sqliteTable(
  "qj_rounds",
  {
    id: text("id").primaryKey(),
    experimentId: text("experiment_id")
      .notNull()
      .references(() => experiments.id, { onDelete: "cascade" }),
    variantKey: text("variant_key").notNull(),
    batch: integer("batch").notNull(),
    qjRoundId: text("qj_round_id"),
    qjProjectId: text("qj_project_id"),
    status: text("status", { enum: qjRoundStatusValues }).notNull(),
    metrics: text("metrics", { mode: "json" }).$type<Record<string, unknown>>(),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("qj_rounds_experiment_variant_batch_unique").on(
      t.experimentId,
      t.variantKey,
      t.batch,
    ),
  ],
);
