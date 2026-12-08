import { eq, inArray } from "drizzle-orm";
import type { DrizzleDb } from "../db/client";
import {
  apiTokens,
  auditLogs,
  configVersions,
  eventWebhooks,
  experimentLinks,
  experimentMetrics,
  experiments,
  layers,
  linkConfigs,
  memberships,
  metricDefinitions,
  qjRounds,
  reportSnapshots,
  rollups,
  tenants,
  trustPolicies,
  users,
  variantQjData,
  variants,
} from "../db/schema";

/**
 * Pre-gzip cap for one tenant export. The route compares the tar byte length
 * (headers + JSONL content) against this before compressing, so a tenant with
 * an enormous event-derived graph is refused deterministically instead of
 * exhausting the Worker's memory while gzip runs.
 */
export const exportLimits = { maxBytes: 20 * 1024 * 1024 };

/**
 * Raised as soon as the accumulated JSONL exceeds the cap. The route maps it
 * to `413 export_too_large`, matching the final tar-size check while aborting
 * before the remaining entities and the tar copy are materialized.
 */
export class TenantExportTooLargeError extends Error {
  constructor() {
    super("export_too_large");
    this.name = "TenantExportTooLargeError";
  }
}

/** D1 caps bound parameters per statement; stay well under it. */
const ID_CHUNK_SIZE = 90;

export interface TenantExportFile {
  name: string;
  content: string;
}

export interface TenantExport {
  files: TenantExportFile[];
  counts: Record<string, number>;
}

/** Query an id list in D1-safe chunks, skipping the empty `IN ()` case. */
async function chunkedByIds<T>(
  ids: readonly string[],
  load: (chunk: string[]) => Promise<T[]>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset < ids.length; offset += ID_CHUNK_SIZE) {
    rows.push(...(await load(ids.slice(offset, offset + ID_CHUNK_SIZE))));
  }
  return rows;
}

function toSnakeCase(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/**
 * Export rows are snake_case with ISO timestamps. JSON-mode columns stay
 * objects; only the top level is renamed so nested payloads keep their shape.
 */
export function toExportRow(row: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[toSnakeCase(key)] = value instanceof Date ? value.toISOString() : value;
  }
  return out;
}

/**
 * Audit details are already credential-redacted at write time, but they can
 * still carry outbound URLs and endpoints. Re-redact those keys so a webhook
 * URL or a sister-link endpoint never rides along with the archive.
 */
const SENSITIVE_EXPORT_KEY =
  /password|token|secret|url|endpoint|credential|cookie|authorization/i;

function redactExportValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactExportValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = SENSITIVE_EXPORT_KEY.test(key)
        ? "[redacted]"
        : redactExportValue(child);
    }
    return out;
  }
  return value;
}

function sanitizeAuditDetail(detail: string | null): string | null {
  if (detail === null) return null;
  try {
    return JSON.stringify(redactExportValue(JSON.parse(detail)));
  } catch {
    return "[unparseable audit detail]";
  }
}

/**
 * Sister-link endpoints are reduced to scheme + host + path. Userinfo, query
 * strings and fragments can carry credentials and are always dropped.
 */
export function sanitizeEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    const withoutFragment = endpoint.split("#")[0] ?? "";
    const withoutQuery = withoutFragment.split("?")[0] ?? "";
    return withoutQuery.replace(/^(https?:\/\/)[^/@]*@/, "$1");
  }
}

function renderJsonl(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return "";
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

/**
 * Collect every business row belonging to one tenant. Credential columns are
 * never selected: `users.password_hash`, `api_tokens.token_hash`,
 * `link_configs.token_ciphertext` and `event_webhooks.url` stay out of the
 * archive by construction.
 */
export async function buildTenantExport(
  db: DrizzleDb,
  tenantId: string,
): Promise<TenantExport> {
  const files: TenantExportFile[] = [];
  const counts: Record<string, number> = {};
  const encoder = new TextEncoder();
  // Tar headers plus block padding are a few hundred bytes per file; counting
  // one 512-byte header per entity keeps the early check conservative.
  let totalBytes = 0;

  function add(entity: string, rows: Array<Record<string, unknown>>): void {
    const content = renderJsonl(rows);
    totalBytes += encoder.encode(content).byteLength + 512;
    if (totalBytes > exportLimits.maxBytes) {
      throw new TenantExportTooLargeError();
    }
    counts[entity] = rows.length;
    files.push({ name: `jsonl/${entity}.jsonl`, content });
  }

  const [tenant] = await db
    .select({
      id: tenants.id,
      name: tenants.name,
      createdAt: tenants.createdAt,
    })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  add("tenants", tenant === undefined ? [] : [toExportRow(tenant)]);

  const membershipRows = await db
    .select()
    .from(memberships)
    .where(eq(memberships.tenantId, tenantId));
  const userIds = membershipRows.map((row) => row.userId);

  const userRows = await chunkedByIds(userIds, (chunk) =>
    db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        status: users.status,
        sessionVersion: users.sessionVersion,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(inArray(users.id, chunk)),
  );
  add("users", userRows.map(toExportRow));
  add("memberships", membershipRows.map(toExportRow));

  const tokenRows = await db
    .select({
      id: apiTokens.id,
      tenantId: apiTokens.tenantId,
      userId: apiTokens.userId,
      name: apiTokens.name,
      prefix: apiTokens.prefix,
      createdAt: apiTokens.createdAt,
      lastUsedAt: apiTokens.lastUsedAt,
      revokedAt: apiTokens.revokedAt,
    })
    .from(apiTokens)
    .where(eq(apiTokens.tenantId, tenantId));
  add("api_tokens", tokenRows.map(toExportRow));

  const auditRows = await db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.tenantId, tenantId));
  add(
    "audit_logs",
    auditRows.map((row) =>
      toExportRow({ ...row, detail: sanitizeAuditDetail(row.detail) }),
    ),
  );

  const layerRows = await db
    .select()
    .from(layers)
    .where(eq(layers.tenantId, tenantId));
  add("layers", layerRows.map(toExportRow));

  const experimentRows = await db
    .select()
    .from(experiments)
    .where(eq(experiments.tenantId, tenantId));
  add("experiments", experimentRows.map(toExportRow));
  const experimentIds = experimentRows.map((row) => row.id);

  const variantRows = await chunkedByIds(experimentIds, (chunk) =>
    db.select().from(variants).where(inArray(variants.experimentId, chunk)),
  );
  add("variants", variantRows.map(toExportRow));

  const configRows = await chunkedByIds(experimentIds, (chunk) =>
    db
      .select()
      .from(configVersions)
      .where(inArray(configVersions.experimentId, chunk)),
  );
  add("config_versions", configRows.map(toExportRow));

  const metricRows = await db
    .select()
    .from(metricDefinitions)
    .where(eq(metricDefinitions.tenantId, tenantId));
  add("metric_definitions", metricRows.map(toExportRow));

  const experimentMetricRows = await chunkedByIds(experimentIds, (chunk) =>
    db
      .select()
      .from(experimentMetrics)
      .where(inArray(experimentMetrics.experimentId, chunk)),
  );
  add("experiment_metrics", experimentMetricRows.map(toExportRow));

  const rollupRows = await chunkedByIds(experimentIds, (chunk) =>
    db.select().from(rollups).where(inArray(rollups.experimentId, chunk)),
  );
  add("rollups", rollupRows.map(toExportRow));

  const snapshotRows = await chunkedByIds(experimentIds, (chunk) =>
    db
      .select()
      .from(reportSnapshots)
      .where(inArray(reportSnapshots.experimentId, chunk)),
  );
  add("report_snapshots", snapshotRows.map(toExportRow));

  const trustRows = await db
    .select()
    .from(trustPolicies)
    .where(eq(trustPolicies.tenantId, tenantId));
  add("trust_policies", trustRows.map(toExportRow));

  const linkRows = await db
    .select({
      id: linkConfigs.id,
      type: linkConfigs.type,
      name: linkConfigs.name,
      endpoint: linkConfigs.endpoint,
      tokenCiphertext: linkConfigs.tokenCiphertext,
      createdAt: linkConfigs.createdAt,
    })
    .from(linkConfigs)
    .where(eq(linkConfigs.tenantId, tenantId));
  add(
    "link_configs",
    linkRows.map((row) =>
      toExportRow({
        id: row.id,
        type: row.type,
        name: row.name,
        endpoint: sanitizeEndpoint(row.endpoint),
        hasToken: row.tokenCiphertext !== null,
        createdAt: row.createdAt,
      }),
    ),
  );

  const experimentLinkRows = await chunkedByIds(experimentIds, (chunk) =>
    db
      .select()
      .from(experimentLinks)
      .where(inArray(experimentLinks.experimentId, chunk)),
  );
  add("experiment_links", experimentLinkRows.map(toExportRow));

  const variantQjRows = await chunkedByIds(experimentIds, (chunk) =>
    db
      .select()
      .from(variantQjData)
      .where(inArray(variantQjData.experimentId, chunk)),
  );
  add("variant_qj_data", variantQjRows.map(toExportRow));

  const qjRoundRows = await chunkedByIds(experimentIds, (chunk) =>
    db.select().from(qjRounds).where(inArray(qjRounds.experimentId, chunk)),
  );
  add("qj_rounds", qjRoundRows.map(toExportRow));

  const [webhook] = await db
    .select({ tenantId: eventWebhooks.tenantId })
    .from(eventWebhooks)
    .where(eq(eventWebhooks.tenantId, tenantId))
    .limit(1);
  add(
    "event_webhooks",
    webhook === undefined
      ? []
      : [{ tenant_id: tenantId, has_webhook: true }],
  );

  const manifest = {
    format: "trafficlab.tenant-export/v1",
    exported_at: new Date().toISOString(),
    tenant: { id: tenantId, name: tenant?.name ?? "" },
    counts,
    credentials: "excluded",
    redactions: [
      "users.password_hash",
      "api_tokens.token_hash",
      "link_configs.token_ciphertext",
      "event_webhooks.url",
    ],
    notes:
      "Credential material is excluded from this archive. Sister-link endpoints " +
      "are reduced to scheme/host/path. The tenant.export audit row is written " +
      "after the archive is built, so it is not included in these counts.",
  };

  const manifestContent = JSON.stringify(manifest, null, 2);
  totalBytes += encoder.encode(manifestContent).byteLength + 512;
  if (totalBytes > exportLimits.maxBytes) {
    throw new TenantExportTooLargeError();
  }
  files.unshift({ name: "manifest.json", content: manifestContent });

  return { files, counts };
}
