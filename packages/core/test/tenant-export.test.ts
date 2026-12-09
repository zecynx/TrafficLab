import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  apiTokens,
  auditLogs,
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
} from "../src/db/schema";
import { buildTar } from "../src/export/tar";
import { buildTenantExport } from "../src/export/tenant-export";
import { openTestDb } from "./support/sqlite";

const TENANT_ID = "tenant-export";
const PASSWORD_HASH = "password-hash-secret-value";
const TOKEN_HASH = "token-hash-secret-value";
const TOKEN_CIPHERTEXT = "enc:v1:token-ciphertext-secret";
const WEBHOOK_URL = "https://hooks.example.com/secret-webhook-path";
const RAW_ENDPOINT =
  "https://user:pass@qj.example.com/api/base?token=query-secret#fragment";
const SANITIZED_ENDPOINT = "https://qj.example.com/api/base";

function readField(header: Uint8Array, offset: number, length: number): string {
  let value = "";
  for (let index = offset; index < offset + length; index += 1) {
    const byte = header[index]!;
    if (byte === 0) break;
    value += String.fromCharCode(byte);
  }
  return value;
}

/** Minimal USTAR reader: name → utf-8 content. */
function untar(tar: Uint8Array): Map<string, string> {
  const decoder = new TextDecoder();
  const files = new Map<string, string>();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readField(header, 0, 100);
    const size = Number.parseInt(readField(header, 124, 12).trim(), 8);
    offset += 512;
    files.set(name, decoder.decode(tar.subarray(offset, offset + size)));
    offset += Math.ceil(size / 512) * 512;
  }
  return files;
}

async function seedTenant(db: Awaited<ReturnType<typeof openTestDb>>["db"]) {
  await db.insert(tenants).values({ id: TENANT_ID, name: "Export tenant" });
  await db.insert(users).values({
    id: "user-export",
    email: "export@example.com",
    name: "Exporter",
    passwordHash: PASSWORD_HASH,
  });
  await db.insert(memberships).values({
    id: "membership-export",
    userId: "user-export",
    tenantId: TENANT_ID,
    role: "tenant_admin",
  });
  await db.insert(apiTokens).values({
    id: "token-export",
    tenantId: TENANT_ID,
    userId: "user-export",
    name: "CI",
    prefix: "tl_",
    tokenHash: TOKEN_HASH,
  });
  await db.insert(auditLogs).values({
    id: "audit-export",
    tenantId: TENANT_ID,
    userId: "user-export",
    action: "event.setWebhook",
    entity: "tenant",
    entityId: TENANT_ID,
    detail: JSON.stringify({
      url: WEBHOOK_URL,
      headers: { authorization: "Bearer secret" },
    }),
  });
  await db.insert(layers).values({
    id: "layer-export",
    tenantId: TENANT_ID,
    name: "Layer",
    salt: "1a2b3c4d5e6f7081",
  });
  await db.insert(experiments).values({
    id: "experiment-export",
    tenantId: TENANT_ID,
    layerId: "layer-export",
    name: "Experiment",
    status: "running",
    rangeStart: 0,
    rangeEnd: 10_000,
    createdBy: "user-export",
  });
  await db.insert(variants).values({
    id: "variant-export",
    experimentId: "experiment-export",
    key: "control",
    name: "Control",
    payload: { a: 1 },
    subStart: 0,
    subEnd: 10_000,
    isControl: true,
  });
  await db.insert(metricDefinitions).values({
    id: "metric-export",
    tenantId: TENANT_ID,
    name: "CTR",
    eventName: "click",
    aggregation: "rate",
    direction: "higher_better",
  });
  await db.insert(experimentMetrics).values({
    id: "em-export",
    experimentId: "experiment-export",
    metricId: "metric-export",
    isPrimary: true,
  });
  await db.insert(rollups).values({
    id: "rollup-export",
    experimentId: "experiment-export",
    variantKey: "control",
    metricId: "metric-export",
    day: "2026-12-01",
    source: "ingest",
    numerator: 10,
    denominator: 100,
  });
  await db.insert(reportSnapshots).values({
    id: "snapshot-export",
    experimentId: "experiment-export",
    payload: { experiment_id: "experiment-export" },
    alerts: [],
  });
  await db.insert(trustPolicies).values({
    tenantId: TENANT_ID,
    action: "layer.create",
    mode: "confirm",
  });
  await db.insert(linkConfigs).values({
    id: "link-export",
    tenantId: TENANT_ID,
    type: "queryjudge",
    name: "QJ",
    endpoint: RAW_ENDPOINT,
    tokenCiphertext: TOKEN_CIPHERTEXT,
  });
  await db.insert(experimentLinks).values({
    experimentId: "experiment-export",
    linkId: "link-export",
    qjEnabled: true,
    sbEnabled: false,
  });
  await db.insert(variantQjData).values({
    experimentId: "experiment-export",
    variantKey: "control",
    resultsCsv: "query,result\nq1,p1",
  });
  await db.insert(qjRounds).values({
    id: "round-export",
    experimentId: "experiment-export",
    variantKey: "control",
    batch: 1,
    status: "done",
  });
  await db.insert(eventWebhooks).values({
    tenantId: TENANT_ID,
    url: WEBHOOK_URL,
  });
}

describe("tenant export", () => {
  it("packs consistent counts and no credentials into a gzipped tar", async () => {
    const { db, close } = openTestDb();
    try {
      await seedTenant(db);
      const built = await buildTenantExport(db, TENANT_ID);
      const archive = gunzipSync(gzipSync(Buffer.from(buildTar(built.files))));
      const files = untar(new Uint8Array(archive));

      expect([...files.keys()]).toContain("manifest.json");
      const manifest = JSON.parse(files.get("manifest.json")!);
      expect(manifest.format).toBe("trafficlab.tenant-export/v1");
      expect(manifest.tenant.id).toBe(TENANT_ID);
      expect(manifest.credentials).toBe("excluded");

      expect(manifest.counts).toMatchObject({
        tenants: 1,
        users: 1,
        memberships: 1,
        api_tokens: 1,
        audit_logs: 1,
        link_configs: 1,
        event_webhooks: 1,
        trust_policies: 1,
      });

      // Every manifest count equals the matching entity's JSONL line count.
      for (const [entity, count] of Object.entries(manifest.counts)) {
        const content = files.get(`jsonl/${entity}.jsonl`);
        expect(content, entity).toBeDefined();
        const lines =
          content === "" || content === undefined
            ? 0
            : content.split("\n").filter((line) => line !== "").length;
        expect(lines, entity).toBe(count);
      }

      const archiveText = [...files.values()].join("\n");
      for (const secret of [
        PASSWORD_HASH,
        TOKEN_HASH,
        TOKEN_CIPHERTEXT,
        WEBHOOK_URL,
        "user:pass",
        "query-secret",
      ]) {
        expect(archiveText).not.toContain(secret);
      }

      const linkRow = JSON.parse(files.get("jsonl/link_configs.jsonl")!);
      expect(linkRow.endpoint).toBe(SANITIZED_ENDPOINT);
      expect(linkRow.has_token).toBe(true);
      expect(linkRow.token_ciphertext).toBeUndefined();

      const userRow = JSON.parse(files.get("jsonl/users.jsonl")!);
      expect(userRow.password_hash).toBeUndefined();

      const auditRow = JSON.parse(files.get("jsonl/audit_logs.jsonl")!);
      expect(JSON.parse(auditRow.detail)).toEqual({
        url: "[redacted]",
        headers: { authorization: "[redacted]" },
      });
    } finally {
      close();
    }
  });
});
