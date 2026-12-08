/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/session";
import { createDb } from "../src/db/client";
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
  type MembershipRole,
} from "../src/db/schema";
import { DEMO_ADMIN_EMAIL } from "../src/demo/gate";
import type { Env } from "../src/env";
import { exportLimits } from "../src/export/tenant-export";
import { app } from "../src/index";
import { SESSION_COOKIE } from "../src/middleware/auth";

const testEnv = env as unknown as Env;
const demoEnv = { ...testEnv, DEMO_MODE: "true" } as Env;
const db = createDb(testEnv);

const BASE = "https://example.com";
const PASSWORD_HASH = "password-hash-secret-value";
const TOKEN_HASH = "token-hash-secret-value";
const TOKEN_CIPHERTEXT = "enc:v1:token-ciphertext-secret";
const WEBHOOK_URL = "https://hooks.example.com/secret-webhook-path";
const RAW_ENDPOINT =
  "https://user:pass@qj.example.com/api/base?token=query-secret#fragment";
const SANITIZED_ENDPOINT = "https://qj.example.com/api/base";

interface SeededTenant {
  tenantId: string;
  userId: string;
  cookie: string;
}

async function seedTenant(
  email: string,
  role: MembershipRole = "tenant_admin",
  label = "A",
): Promise<SeededTenant> {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: `${label} 的团队` });
  await db.insert(users).values({
    id: userId,
    email,
    name: label,
    passwordHash: PASSWORD_HASH,
    status: "active",
  });
  await db.insert(memberships).values({
    id: crypto.randomUUID(),
    userId,
    tenantId,
    role,
  });
  const token = await createSession(testEnv.SESSIONS, { userId, tenantId });
  return { tenantId, userId, cookie: `${SESSION_COOKIE}=${token}` };
}

interface SeededArchive {
  tenant: SeededTenant;
  layerId: string;
  experimentId: string;
  metricId: string;
  linkId: string;
}

/** Seed one tenant's full business graph, including credential material. */
async function seedBusinessData(
  tenant: SeededTenant,
  suffix: string,
): Promise<SeededArchive> {
  const layerId = `layer-${suffix}`;
  const experimentId = `experiment-${suffix}`;
  const metricId = `metric-${suffix}`;
  const linkId = `link-${suffix}`;

  await db.insert(apiTokens).values({
    id: `token-${suffix}`,
    tenantId: tenant.tenantId,
    userId: tenant.userId,
    name: `cli-${suffix}`,
    prefix: "tl_abcdefgh",
    tokenHash: `${TOKEN_HASH}-${suffix}`,
  });

  await db.insert(auditLogs).values({
    id: `audit-${suffix}`,
    tenantId: tenant.tenantId,
    userId: tenant.userId,
    action: "layer.create",
    entity: "layer",
    entityId: layerId,
    // Audit writes already redact credential-looking keys, but URLs and
    // endpoints survive; the export must re-redact them.
    detail: JSON.stringify({
      input: {
        url: WEBHOOK_URL,
        endpoint: RAW_ENDPOINT,
        token: "plain-token-value",
      },
    }),
  });

  await db.insert(layers).values({
    id: layerId,
    tenantId: tenant.tenantId,
    name: "checkout",
    description: "checkout experiments",
    salt: "0123456789abcdef",
  });

  await db.insert(experiments).values({
    id: experimentId,
    tenantId: tenant.tenantId,
    layerId,
    name: "Checkout v2",
    status: "running",
    rangeStart: 0,
    rangeEnd: 1000,
    createdBy: tenant.userId,
  });

  await db.insert(variants).values([
    {
      id: `variant-control-${suffix}`,
      experimentId,
      key: "control",
      name: "Control",
      payload: { color: "blue" },
      subStart: 0,
      subEnd: 500,
      isControl: true,
    },
    {
      id: `variant-treatment-${suffix}`,
      experimentId,
      key: "treatment",
      name: "Treatment",
      payload: { color: "green" },
      subStart: 500,
      subEnd: 1000,
      isControl: false,
    },
  ]);

  await db.insert(configVersions).values({
    id: `config-${suffix}`,
    experimentId,
    version: 1,
    changeSummary: "initial",
    snapshot: { experiment: { name: "Checkout v2" }, variants: [] },
  });

  await db.insert(metricDefinitions).values({
    id: metricId,
    tenantId: tenant.tenantId,
    name: "conversion",
    eventName: "purchase",
    aggregation: "rate",
    denominatorEvent: "exposure",
    direction: "higher_better",
  });

  await db.insert(experimentMetrics).values({
    id: `experiment-metric-${suffix}`,
    experimentId,
    metricId,
    isPrimary: true,
  });

  await db.insert(rollups).values({
    id: `rollup-${suffix}`,
    experimentId,
    variantKey: "treatment",
    metricId,
    day: "2024-01-15",
    source: "pipeline",
    numerator: 10,
    denominator: 100,
  });

  await db.insert(reportSnapshots).values({
    id: `snapshot-${suffix}`,
    experimentId,
    payload: { summary: { total: 100 } },
    alerts: [],
  });

  await db.insert(trustPolicies).values({
    tenantId: tenant.tenantId,
    action: "experiment.delete",
    mode: "auto",
  });

  await db.insert(linkConfigs).values({
    id: linkId,
    tenantId: tenant.tenantId,
    type: "queryjudge",
    name: "QJ",
    endpoint: RAW_ENDPOINT,
    tokenCiphertext: TOKEN_CIPHERTEXT,
  });

  await db.insert(experimentLinks).values({
    experimentId,
    linkId,
    qjEnabled: true,
    qjQueriesCsv: "text,category,query_type,frequency\na,b,c,1",
  });

  await db.insert(variantQjData).values({
    experimentId,
    variantKey: "control",
    resultsCsv: "query,product_id\na,1",
  });

  await db.insert(qjRounds).values({
    id: `round-${suffix}`,
    experimentId,
    variantKey: "control",
    batch: 1,
    qjRoundId: "qj-round-1",
    status: "done",
  });

  await db.insert(eventWebhooks).values({
    tenantId: tenant.tenantId,
    url: WEBHOOK_URL,
  });

  return { tenant, layerId, experimentId, metricId, linkId };
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const body = new Response(bytes).body;
  if (body === null) throw new Error("archive has no body");
  const stream = body.pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function readTarString(block: Uint8Array, offset: number, length: number): string {
  let end = offset;
  while (end < offset + length && block[end] !== 0) end += 1;
  return new TextDecoder().decode(block.subarray(offset, end));
}

/** Independent USTAR reader used to verify the worker's hand-rolled writer. */
function parseTar(bytes: Uint8Array): Map<string, string> {
  const entries = new Map<string, string>();
  const decoder = new TextDecoder();
  let offset = 0;

  while (offset + 512 <= bytes.length) {
    const block = bytes.subarray(offset, offset + 512);
    if (block.every((value) => value === 0)) break;

    const name = readTarString(block, 0, 100);
    const size = Number.parseInt(
      readTarString(block, 124, 12).trim() || "0",
      8,
    );
    const start = offset + 512;
    entries.set(name, decoder.decode(bytes.subarray(start, start + size)));
    offset = start + Math.ceil(size / 512) * 512;
  }

  return entries;
}

function jsonlRows(content: string | undefined): Array<Record<string, unknown>> {
  if (content === undefined || content.trim() === "") return [];
  return content
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function download(
  path: string,
  cookie: string,
  targetEnv: Env = testEnv,
): Promise<{ entries: Map<string, string>; response: Response }> {
  const response = await app.request(
    `${BASE}${path}`,
    { headers: { cookie } },
    targetEnv,
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    response,
    entries: parseTar(await gunzip(bytes)),
  };
}

async function callExport(
  cookie: string,
  path = "/api/tenant/export",
  targetEnv: Env = testEnv,
): Promise<Response> {
  return SELF.fetch(`${BASE}${path}`, { headers: { cookie } });
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(apiTokens);
  await db.delete(eventWebhooks);
  await db.delete(qjRounds);
  await db.delete(variantQjData);
  await db.delete(experimentLinks);
  await db.delete(linkConfigs);
  await db.delete(trustPolicies);
  await db.delete(reportSnapshots);
  await db.delete(rollups);
  await db.delete(experimentMetrics);
  await db.delete(metricDefinitions);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
});

describe("GET /tenant/export", () => {
  it("streams a gzip tar with manifest counts and no credential material", async () => {
    const tenantA = await seedTenant("a@example.com");
    const archive = await seedBusinessData(tenantA, "a");

    // A second tenant with identical names must never leak into A's archive.
    const tenantB = await seedTenant("b@example.com", "tenant_admin", "B");
    const archiveB = await seedBusinessData(tenantB, "b");

    const { response, entries } = await download(
      "/v1/tenant/export",
      tenantA.cookie,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/gzip");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(response.headers.get("content-disposition")).toContain(
      "trafficlab-export.tar.gz",
    );

    const manifestContent = entries.get("manifest.json");
    expect(manifestContent).toBeTypeOf("string");
    const manifest = JSON.parse(manifestContent!) as {
      format: string;
      exported_at: string;
      tenant: { id: string; name: string };
      counts: Record<string, number>;
      credentials: string;
      redactions: string[];
      notes: string;
    };

    expect(manifest.format).toBe("trafficlab.tenant-export/v1");
    expect(manifest.exported_at).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(manifest.exported_at))).toBe(false);
    expect(manifest.tenant).toEqual({ id: tenantA.tenantId, name: "A 的团队" });
    expect(manifest.credentials).toBe("excluded");
    expect(manifest.redactions).toEqual([
      "users.password_hash",
      "api_tokens.token_hash",
      "link_configs.token_ciphertext",
      "event_webhooks.url",
    ]);
    expect(manifest.notes).toEqual(expect.any(String));

    // Every counted entity has a matching JSONL file whose line count agrees.
    const expectedCounts: Record<string, number> = {
      tenants: 1,
      users: 1,
      memberships: 1,
      api_tokens: 1,
      audit_logs: 1,
      layers: 1,
      experiments: 1,
      variants: 2,
      config_versions: 1,
      metric_definitions: 1,
      experiment_metrics: 1,
      rollups: 1,
      report_snapshots: 1,
      trust_policies: 1,
      link_configs: 1,
      experiment_links: 1,
      variant_qj_data: 1,
      qj_rounds: 1,
      event_webhooks: 1,
    };

    for (const [entity, count] of Object.entries(expectedCounts)) {
      const content = entries.get(`jsonl/${entity}.jsonl`);
      expect(content, `jsonl/${entity}.jsonl`).toBeTypeOf("string");
      expect(manifest.counts[entity], entity).toBe(count);
      expect(jsonlRows(content).length, entity).toBe(count);
    }

    const users = jsonlRows(entries.get("jsonl/users.jsonl"));
    expect(users[0]).toMatchObject({
      id: tenantA.userId,
      email: "a@example.com",
      name: "A",
      status: "active",
      session_version: 0,
    });
    expect(users[0]).not.toHaveProperty("password_hash");
    expect(users[0]).not.toHaveProperty("passwordHash");
    expect(users[0]!.created_at).toEqual(expect.any(String));

    const auditRows = jsonlRows(entries.get("jsonl/audit_logs.jsonl"));
    expect(JSON.parse(auditRows[0]!.detail as string)).toEqual({
      input: {
        url: "[redacted]",
        endpoint: "[redacted]",
        token: "[redacted]",
      },
    });

    const tokens = jsonlRows(entries.get("jsonl/api_tokens.jsonl"));    expect(tokens[0]).toMatchObject({
      id: "token-a",
      tenant_id: tenantA.tenantId,
      user_id: tenantA.userId,
      name: "cli-a",
      prefix: "tl_abcdefgh",
    });
    expect(tokens[0]).not.toHaveProperty("token_hash");
    expect(tokens[0]).not.toHaveProperty("tokenHash");

    const links = jsonlRows(entries.get("jsonl/link_configs.jsonl"));
    expect(links[0]).toMatchObject({
      id: archive.linkId,
      type: "queryjudge",
      name: "QJ",
      endpoint: SANITIZED_ENDPOINT,
      has_token: true,
    });
    expect(links[0]).not.toHaveProperty("token_ciphertext");
    expect(links[0]).not.toHaveProperty("tokenCiphertext");

    const webhooks = jsonlRows(entries.get("jsonl/event_webhooks.jsonl"));
    expect(webhooks).toEqual([
      { tenant_id: tenantA.tenantId, has_webhook: true },
    ]);

    // Older entities keep snake_case keys with ISO timestamps.
    const layersRows = jsonlRows(entries.get("jsonl/layers.jsonl"));
    expect(layersRows[0]).toMatchObject({
      id: archive.layerId,
      tenant_id: tenantA.tenantId,
      name: "checkout",
      salt: "0123456789abcdef",
    });
    expect(layersRows[0]!.created_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
    );

    // Nothing tenant B said or held may appear anywhere in the archive.
    const allContent = [...entries.values()].join("\n");
    expect(allContent).not.toContain(tenantB.tenantId);
    expect(allContent).not.toContain(tenantB.userId);
    expect(allContent).not.toContain("b@example.com");
    expect(allContent).not.toContain(archiveB.layerId);
    expect(allContent).not.toContain(archiveB.experimentId);

    // Credentials are stripped at the column and URL level.
    expect(allContent).not.toContain(PASSWORD_HASH);
    expect(allContent).not.toContain(TOKEN_HASH);
    expect(allContent).not.toContain(TOKEN_CIPHERTEXT);
    expect(allContent).not.toContain(WEBHOOK_URL);
    expect(allContent).not.toContain("user:pass");
    expect(allContent).not.toContain("query-secret");
    expect(allContent).not.toContain("plain-token-value");
  });

  it("serves the same archive under /api and /v1", async () => {
    const tenant = await seedTenant("alias@example.com");

    for (const path of ["/api/tenant/export", "/v1/tenant/export"]) {
      const res = await callExport(tenant.cookie, path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type"), path).toContain(
        "application/gzip",
      );
    }
  });

  it("rejects non-admin and anonymous requests", async () => {
    const admin = await seedTenant("owner@example.com");
    const experience = await seedTenant("experimenter@example.com", "experimenter");

    const forbidden = await callExport(experience.cookie);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "forbidden" });

    const anonymous = await SELF.fetch(`${BASE}/api/tenant/export`);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ error: "unauthorized" });

    // Sanity: the admin credential used elsewhere is valid.
    const ok = await callExport(admin.cookie);
    expect(ok.status).toBe(200);
  });

  it("rejects demo accounts with demo_guarded", async () => {
    const demo = await seedTenant(DEMO_ADMIN_EMAIL);

    const response = await app.request(
      `${BASE}/api/tenant/export`,
      { headers: { cookie: demo.cookie } },
      demoEnv,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "demo_guarded" });
  });

  it("returns 413 export_too_large when the pre-gzip archive exceeds the cap", async () => {
    const tenant = await seedTenant("cap@example.com");
    await seedBusinessData(tenant, "cap");

    const original = exportLimits.maxBytes;
    exportLimits.maxBytes = 64;
    try {
      const response = await callExport(tenant.cookie);
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: "export_too_large" });

      // No audit row for a refused export.
      const rows = await db
        .select({ id: auditLogs.id })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.tenantId, tenant.tenantId),
            eq(auditLogs.action, "tenant.export"),
          ),
        );
      expect(rows).toHaveLength(0);
    } finally {
      exportLimits.maxBytes = original;
    }
  });

  it("writes a tenant.export audit row after building the archive", async () => {
    const tenant = await seedTenant("audit@example.com");
    await seedBusinessData(tenant, "audit");

    const { entries } = await download("/api/tenant/export", tenant.cookie);
    const manifest = JSON.parse(entries.get("manifest.json")!) as {
      counts: Record<string, number>;
    };

    // The manifest was assembled before the export audit row existing.
    expect(manifest.counts.audit_logs).toBe(1);

    const rows = await db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.tenantId, tenant.tenantId),
          eq(auditLogs.action, "tenant.export"),
        ),
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: tenant.tenantId,
      userId: tenant.userId,
      entity: "tenant",
      entityId: tenant.tenantId,
    });
    expect(JSON.parse(rows[0]!.detail!)).toEqual(manifest.counts);
  });
});
