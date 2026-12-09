/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, getAction, type Actor } from "../src/actions";
import { createDb } from "../src/db/client";
import { actionBase } from "./support/action-base";
import {
  auditLogs,
  configVersions,
  experimentLinks,
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  qjRounds,
  reportSnapshots,
  rollups,
  tenants,
  variants,
  type ExperimentStatus,
  type MetricAggregation,
  type MetricDirection,
} from "../src/db/schema";
import type { Env } from "../src/env";
import { renderReportCsv } from "../src/actions/report";
import type {
  ReportMetricValue,
  ReportPayload,
  ReportVariant,
} from "../src/reports/compute";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const eventsQueue = { send: async () => ({}) } as unknown as Queue;
const base = actionBase(db, eventsQueue);

const DAY = "2024-01-15";

/**
 * Pinned by the M7 contract: exports and the report page read the same
 * `computeReport` payload, and these are the exact CSV columns.
 */
const CSV_HEADER =
  "experiment_id,variant_key,is_control,metric_id,metric_name,aggregation,value,numerator,denominator,uplift_abs,uplift_rel,p_value,significant";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(reportSnapshots);
  await db.delete(rollups);
  await db.delete(experimentMetrics);
  await db.delete(qjRounds);
  await db.delete(experimentLinks);
  await db.delete(configVersions);
  await db.delete(variants);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(metricDefinitions);
  await db.delete(tenants);
});

function actor(tenantId: string, role: Actor["role"]): Actor {
  return {
    type: "user",
    userId: `user-${role}`,
    tenantId,
    role,
    authMethod: "session",
  };
}

async function seedTenant(): Promise<string> {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: `Tenant ${tenantId}` });
  return tenantId;
}

interface Scenario {
  tenantId: string;
  experimentId: string;
}

/** A running 50/50 two-arm experiment (range 0..10000) with one config version. */
async function seedBase(
  options: { status?: ExperimentStatus } = {},
): Promise<Scenario> {
  const tenantId = await seedTenant();
  const layerId = crypto.randomUUID();
  const experimentId = crypto.randomUUID();

  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `Layer ${layerId}`,
    salt: "0123456789abcdef",
  });
  await db.insert(experiments).values({
    id: experimentId,
    tenantId,
    layerId,
    name: `Experiment ${experimentId}`,
    status: options.status ?? "running",
    rangeStart: 0,
    rangeEnd: 10_000,
    createdBy: crypto.randomUUID(),
  });
  await db.insert(variants).values([
    {
      id: crypto.randomUUID(),
      experimentId,
      key: "control",
      name: "control",
      payload: {},
      subStart: 0,
      subEnd: 5_000,
      isControl: true,
    },
    {
      id: crypto.randomUUID(),
      experimentId,
      key: "treatment",
      name: "treatment",
      payload: {},
      subStart: 5_000,
      subEnd: 10_000,
      isControl: false,
    },
  ]);
  await db.insert(configVersions).values({
    id: crypto.randomUUID(),
    experimentId,
    version: 1,
    changeSummary: "initial",
    snapshot: {},
    createdAt: new Date(),
  });

  return { tenantId, experimentId };
}

async function seedMetric(
  tenantId: string,
  options: {
    name?: string;
    aggregation?: MetricAggregation;
    direction?: MetricDirection;
    isGuardrail?: boolean;
    denominatorEvent?: string | null;
  } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(metricDefinitions).values({
    id,
    tenantId,
    name: options.name ?? `Metric ${id}`,
    eventName: options.isGuardrail === true ? "error" : "purchase",
    aggregation: options.aggregation ?? "rate",
    denominatorEvent: options.denominatorEvent ?? null,
    valuePath: null,
    direction: options.direction ?? "higher_better",
    isGuardrail: options.isGuardrail ?? false,
  });
  return id;
}

async function attach(
  experimentId: string,
  metricId: string,
  isPrimary: boolean,
  createdAt?: Date,
): Promise<void> {
  await db.insert(experimentMetrics).values({
    id: crypto.randomUUID(),
    experimentId,
    metricId,
    isPrimary,
    ...(createdAt === undefined ? {} : { createdAt }),
  });
}

async function addRollup(
  experimentId: string,
  variantKey: string,
  metricId: string,
  numerator: number,
  denominator: number,
): Promise<void> {
  await db.insert(rollups).values({
    id: crypto.randomUUID(),
    experimentId,
    variantKey,
    metricId,
    day: DAY,
    source: "ingest",
    numerator,
    denominator,
    sumSquares: 0,
  });
}

/** Enable both sister links so the JSON export must carry their blocks too. */
async function seedLinks(experimentId: string): Promise<void> {
  await db.insert(experimentLinks).values({
    experimentId,
    qjEnabled: true,
    sbEnabled: true,
  });
  for (const variantKey of ["control", "treatment"]) {
    await db.insert(qjRounds).values({
      id: crypto.randomUUID(),
      experimentId,
      variantKey,
      batch: 1,
      qjRoundId: `round-${variantKey}`,
      qjProjectId: "proj-1",
      status: "done",
      metrics: { overall: { ndcg: { "10": 0.81 } } },
      error: null,
    });
  }
}

function csvLines(csv: string): string[] {
  return csv.split("\n").filter((line) => line !== "");
}

/** One parsed data row; values in the pinned column order. */
function parseRow(line: string): string[] {
  return line.split(",");
}

function metricValue(
  overrides: Partial<ReportMetricValue> = {},
): ReportMetricValue {
  return {
    metric_id: "metric-1",
    name: "Metric",
    aggregation: "rate",
    direction: "higher_better",
    is_guardrail: false,
    is_primary: false,
    value: 0.1,
    numerator: 100,
    denominator: 1_000,
    uplift_abs: null,
    uplift_rel: null,
    p_value: null,
    significant: false,
    ...overrides,
  };
}

function variant(overrides: Partial<ReportVariant> = {}): ReportVariant {
  return {
    key: "control",
    name: "control",
    is_control: true,
    metrics: [metricValue()],
    ...overrides,
  };
}

function payload(overrides: Partial<ReportPayload> = {}): ReportPayload {
  return {
    experiment_id: "experiment-1",
    status: "running",
    config_version: 1,
    day_range: { start: DAY, end: DAY },
    primary_metric_id: "metric-1",
    variants: [],
    srm: {
      available: false,
      chi2: null,
      df: 1,
      p: null,
      breached: false,
      expected: [],
      observed: [],
    },
    guardrails: [],
    alerts: [],
    suggested_conclusion: {
      type: "extend",
      text: "证据不足，建议延长实验/继续观察",
    },
    computed_at: "2024-01-15T00:00:00.000Z",
    ...overrides,
  };
}

/** Export an experiment in one of the two pinned formats. */
async function exportReport(
  tenantId: string,
  experimentId: string,
  format: "csv" | "json",
  role: Actor["role"] = "viewer",
): Promise<any> {
  return dispatchAction(base, actor(tenantId, role), "report.export", {
    experiment_id: experimentId,
    format,
  });
}

describe("report.export", () => {
  it("returns exactly the report.get payload for the json format", async () => {
    const scenario = await seedBase();
    const primaryMetricId = await seedMetric(scenario.tenantId);
    await attach(scenario.experimentId, primaryMetricId, true);
    await addRollup(scenario.experimentId, "control", primaryMetricId, 100, 1_000);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 120, 1_000);
    await seedLinks(scenario.experimentId);

    const report = (await dispatchAction(
      base,
      actor(scenario.tenantId, "experimenter"),
      "report.get",
      { experiment_id: scenario.experimentId },
    )) as any;
    const exported = await exportReport(
      scenario.tenantId,
      scenario.experimentId,
      "json",
    );

    // Both are computed live, so only the ISO timestamp may differ between
    // the two calls. Everything else must be byte-for-byte identical data.
    expect(report.computed_at).toEqual(expect.any(String));
    expect(exported.computed_at).toEqual(expect.any(String));
    const reportWithoutTimestamp = { ...report, computed_at: undefined };
    const exportedWithoutTimestamp = { ...exported, computed_at: undefined };
    expect(exportedWithoutTimestamp).toEqual(reportWithoutTimestamp);
    expect(Object.keys(exported)).toEqual(Object.keys(report));
    // The sister-link blocks travel with the JSON payload, per "directly
    // return the report.get payload".
    expect(exported.qj).toEqual(report.qj);
    expect(exported.sb).toEqual({
      enabled: false,
      reason: "caseloop_pending_variant_tag",
    });
  });

  it("renders the pinned csv header, one row per variant × metric, and the same values as json", async () => {
    const scenario = await seedBase();
    const primaryMetricId = await seedMetric(scenario.tenantId, {
      name: "=SUM(Conversion)",
    });
    const guardrailMetricId = await seedMetric(scenario.tenantId, {
      name: "Exit rate",
      isGuardrail: true,
    });
    await attach(scenario.experimentId, primaryMetricId, true);
    await attach(scenario.experimentId, guardrailMetricId, false);
    await addRollup(scenario.experimentId, "control", primaryMetricId, 100, 1_000);
    await addRollup(scenario.experimentId, "treatment", primaryMetricId, 120, 1_000);
    await addRollup(scenario.experimentId, "control", guardrailMetricId, 300, 1_000);
    await addRollup(scenario.experimentId, "treatment", guardrailMetricId, 150, 1_000);

    const exportedJson = await exportReport(
      scenario.tenantId,
      scenario.experimentId,
      "json",
    );
    const exportedCsv = (await exportReport(
      scenario.tenantId,
      scenario.experimentId,
      "csv",
    )) as { csv: string };

    expect(Object.keys(exportedCsv)).toEqual(["csv"]);

    const lines = csvLines(exportedCsv.csv);
    expect(lines[0]).toBe(CSV_HEADER);

    const dataLines = lines.slice(1).filter((line) => !line.startsWith("#"));
    expect(dataLines).toHaveLength(
      exportedJson.variants.length * exportedJson.variants[0].metrics.length,
    );

    let rowIndex = 0;
    for (const variant of exportedJson.variants) {
      for (const metric of variant.metrics) {
        const cells = parseRow(dataLines[rowIndex]!);
        expect(cells).toHaveLength(13);
        expect(cells).toEqual([
          exportedJson.experiment_id,
          variant.key,
          String(variant.is_control),
          metric.metric_id,
          // The metric name starts with "=" and is neutralised in the CSV.
          metric.name.startsWith("=") ? `'${metric.name}` : metric.name,
          metric.aggregation,
          metric.value === null ? "" : String(metric.value),
          String(metric.numerator),
          String(metric.denominator),
          metric.uplift_abs === null ? "" : String(metric.uplift_abs),
          metric.uplift_rel === null ? "" : String(metric.uplift_rel),
          metric.p_value === null ? "" : String(metric.p_value),
          String(metric.significant),
        ]);
        rowIndex += 1;
      }
    }

    // Tail meta comments pin SRM and the suggested conclusion.
    const metaLines = lines.filter((line) => line.startsWith("#"));
    expect(metaLines).toHaveLength(2);
    expect(metaLines[0]).toContain("srm");
    expect(metaLines[0]).toContain("available=true");
    expect(metaLines[0]).toContain("breached=false");
    expect(metaLines[1]).toContain("conclusion");
    expect(metaLines[1]).toContain(
      `type=${exportedJson.suggested_conclusion.type}`,
    );
    // The pinned columns cannot carry the link blocks; JSON remains the format
    // that exposes qj/sb.
    expect(lines[0]).not.toContain("qj");
    expect(lines[0]).not.toContain("sb");
  });

  it("neutralises formula prefixes in text cells but keeps negative numbers numeric", () => {
    const dangerousNames = ["=SUM(A1)", "+1", "-1", "@cmd", '=SUM(A1,A2)'];
    const csv = renderReportCsv(
      payload({
        variants: [
          variant({
            metrics: dangerousNames.map((name, index) =>
              metricValue({
                metric_id: `metric-${index}`,
                name,
                value: 0.05,
                uplift_abs: -0.05,
                uplift_rel: -0.5,
                p_value: 0.04,
                significant: true,
              }),
            ),
          }),
        ],
      }),
    );

    const lines = csvLines(csv);
    expect(lines[0]).toBe(CSV_HEADER);
    const dataLines = lines.slice(1).filter((line) => !line.startsWith("#"));
    expect(dataLines).toHaveLength(dangerousNames.length);

    // Every text cell whose value starts with a formula trigger is prefixed.
    for (const name of ["=SUM(A1)", "+1", "-1", "@cmd"]) {
      expect(dataLines.some((line) => line.includes(`'${name}`))).toBe(true);
      expect(dataLines.some((line) => line.includes(`,${name},`))).toBe(false);
    }

    // A comma in a neutralised name is RFC-4180 quoted.
    expect(csv).toContain('"\'=SUM(A1,A2)"');

    // Numbers are never escaped: a legitimate negative uplift must stay
    // parseable as a number and identical to the JSON value.
    const row = dataLines.find((line) => line.includes("'-1"))!;
    expect(row).toContain(",-0.05,");
    expect(row).toContain(",-0.5,");
    expect(row).not.toContain("'-0.05");
  });

  it("neutralises formula triggers behind leading whitespace", () => {
    const names = [" =SUM(A1)", "\t=SUM(A1)", "\t@cmd", " -1"];
    const csv = renderReportCsv(
      payload({
        variants: [
          variant({
            metrics: names.map((name, index) =>
              metricValue({ metric_id: `metric-${index}`, name }),
            ),
          }),
        ],
      }),
    );

    const lines = csvLines(csv);
    const dataLines = lines.slice(1).filter((line) => !line.startsWith("#"));
    expect(dataLines).toHaveLength(names.length);

    names.forEach((name, index) => {
      const cells = parseRow(dataLines[index]!);
      // The apostrophe goes before the original value, so the leading
      // whitespace and the formula trigger both survive.
      expect(cells[4], JSON.stringify(name)).toBe(`'${name}`);
    });
  });

  it("is open to every authenticated role and records a summary audit row", async () => {
    const scenario = await seedBase();
    const metricId = await seedMetric(scenario.tenantId);
    await attach(scenario.experimentId, metricId, true);
    await addRollup(scenario.experimentId, "control", metricId, 100, 1_000);
    await addRollup(scenario.experimentId, "treatment", metricId, 120, 1_000);

    expect(getAction("report.export")).toMatchObject({
      trustDefault: "auto",
      audit: { entity: "report", mode: "summary" },
      permission: {
        kind: "role",
        roles: ["tenant_admin", "experimenter", "viewer"],
      },
    });

    for (const role of ["tenant_admin", "experimenter", "viewer"] as const) {
      const exported = await exportReport(
        scenario.tenantId,
        scenario.experimentId,
        "json",
        role,
      );
      expect(exported.experiment_id).toBe(scenario.experimentId);
    }

    const rows = await db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.tenantId, scenario.tenantId),
          eq(auditLogs.action, "report.export"),
        ),
      );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({ entity: "report", detail: null });
    }
  });

  it("returns 404 for an unknown or cross-tenant experiment", async () => {
    const scenario = await seedBase();
    const otherTenantId = await seedTenant();

    for (const format of ["csv", "json"] as const) {
      await expect(
        exportReport(otherTenantId, scenario.experimentId, format),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });

      await expect(
        exportReport(scenario.tenantId, crypto.randomUUID(), format),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
    }
  });

  it("returns 400 no_metrics for an experiment with no attached metrics", async () => {
    const scenario = await seedBase();

    for (const format of ["csv", "json"] as const) {
      await expect(
        exportReport(scenario.tenantId, scenario.experimentId, format),
      ).rejects.toMatchObject({ status: 400, code: "no_metrics" });
    }
  });

  it("rejects an unknown format as 400 invalid_params", async () => {
    const scenario = await seedBase();
    const metricId = await seedMetric(scenario.tenantId);
    await attach(scenario.experimentId, metricId, true);

    await expect(
      dispatchAction(
        base,
        actor(scenario.tenantId, "viewer"),
        "report.export",
        { experiment_id: scenario.experimentId, format: "xml" },
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });
});
