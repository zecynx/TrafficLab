import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTestServer, type TestServer } from "./support/server";

interface Assignment {
  unit_id: string;
  bucket: number;
  experiment_id: string | null;
  variant_key: string | null;
  config_version: number | null;
  is_control: boolean | null;
}

interface ReportMetric {
  metric_id: string;
  name: string;
  aggregation: string;
  is_primary: boolean;
  numerator: number;
  denominator: number;
  value: number | null;
}

interface ReportVariant {
  key: string;
  is_control: boolean;
  metrics: ReportMetric[];
}

interface Report {
  experiment_id: string;
  status: string;
  config_version: number;
  primary_metric_id: string | null;
  day_range: { start: string | null; end: string | null };
  variants: ReportVariant[];
  computed_at: string;
}

interface IngestResult {
  accepted: number;
  invalid: number;
  invalid_samples: unknown[];
}

interface SeededExperiment {
  layerId: string;
  experimentId: string;
  metricId: string;
}

let server: TestServer;

beforeEach(async () => {
  server = await startTestServer();
});

afterEach(async () => {
  await server.close();
});

/** Total numerator/denominator across every variant × metric in a report. */
function reportTotals(report: Report): { numerator: number; denominator: number } {
  const totals = { numerator: 0, denominator: 0 };
  for (const variant of report.variants) {
    for (const metric of variant.metrics) {
      totals.numerator += metric.numerator;
      totals.denominator += metric.denominator;
    }
  }
  return totals;
}

/**
 * Drive the public HTTP surface through the same steps a real deployment does:
 * first admin, a layer, a running 50/50 experiment, and one attached
 * conversion metric. Nothing here reaches into the server internals.
 */
async function seedRunningExperiment(): Promise<SeededExperiment> {
  await server.register();
  await server.login();

  const layer = await server.action<{ id: string; name: string }>("layer.create", {
    name: "checkout",
    description: "checkout flow",
  });

  const experiment = await server.action<{ id: string }>("experiment.create", {
    layer_id: layer.id,
    name: "Checkout experiment",
    traffic_share: 1,
    unallocated: "control",
    variants: [
      {
        key: "control",
        name: "Control",
        share: 0.5,
        payload: { color: "blue" },
        is_control: true,
      },
      {
        key: "treatment",
        name: "Treatment",
        share: 0.5,
        payload: { color: "green" },
        is_control: false,
      },
    ],
  });

  const started = await server.action<{
    id: string;
    status: string;
    configVersion: number;
  }>("experiment.start", { id: experiment.id });
  expect(started.status).toBe("running");
  expect(started.configVersion).toBe(2);

  const metric = await server.action<{ id: string }>("metric.create", {
    name: "Conversion",
    event_name: "purchase",
    aggregation: "rate",
    direction: "higher_better",
  });
  await server.action("metric.attach", {
    experiment_id: experiment.id,
    metric_id: metric.id,
    is_primary: true,
  });

  return {
    layerId: layer.id,
    experimentId: experiment.id,
    metricId: metric.id,
  };
}

/**
 * Alternating exposure/purchase rows: `count`/2 feed the metric denominator and
 * `count`/2 the numerator. Every row has a unique event id so the batch is
 * fully claimable, and unit ids stay inside the experiment's 100% traffic
 * range so every row is attributable.
 */
function makeEvents(
  experimentId: string,
  count: number,
  prefix: string,
): Array<{
  event_id: string;
  unit_id: string;
  experiment_id: string;
  event_name: string;
  ts: number;
  props: { value: number };
}> {
  const baseTs = Date.now() - 60_000;
  return Array.from({ length: count }, (_, index) => ({
    event_id: `${prefix}-${index}`,
    unit_id: `${prefix}-unit-${index}`,
    experiment_id: experimentId,
    event_name: index % 2 === 0 ? "exposure" : "purchase",
    ts: baseTs + index,
    props: { value: index },
  }));
}

async function ingest(events: unknown[]): Promise<IngestResult> {
  return server.action<IngestResult>("event.ingest", { events });
}

describe("server end-to-end API", () => {
  it("runs auth → layer → experiment → assignment → ingest → report → export", async () => {
    const seeded = await seedRunningExperiment();

    const unitIds = Array.from({ length: 8 }, (_, index) => `user-${index}`);
    const assignment = await server.action<{ assignments: Assignment[] }>(
      "assignment.assign",
      { layer_id: seeded.layerId, unit_ids: unitIds },
    );

    expect(assignment.assignments).toHaveLength(unitIds.length);
    expect(assignment.assignments.map((entry) => entry.unit_id)).toEqual(unitIds);
    for (const entry of assignment.assignments) {
      expect(entry.bucket).toEqual(expect.any(Number));
      expect(entry.bucket).toBeGreaterThanOrEqual(0);
      expect(entry.bucket).toBeLessThan(10_000);
      expect(entry.experiment_id).toBe(seeded.experimentId);
      expect(["control", "treatment"]).toContain(entry.variant_key);
      expect(entry.config_version).toBe(2);
      expect(entry.is_control).toEqual(expect.any(Boolean));
    }

    const events = makeEvents(seeded.experimentId, 50, "e2e");
    const ingested = await ingest(events);
    expect(ingested).toEqual({
      accepted: 50,
      invalid: 0,
      invalid_samples: [],
    });

    const day = new Date(events[0]!.ts).toISOString().slice(0, 10);
    // The queue is asynchronous: poll the real report endpoint until both
    // accumulators reach the exact totals the batch contributes (25 + 25).
    const report = await server.waitFor(
      async () => {
        const current = await server.action<Report>("report.get", {
          experiment_id: seeded.experimentId,
        });
        const totals = reportTotals(current);
        return totals.numerator === 25 && totals.denominator === 25
          ? current
          : null;
      },
      { description: "event rollups to reach 25 purchase / 25 exposure" },
    );

    expect(report.experiment_id).toBe(seeded.experimentId);
    expect(report.status).toBe("running");
    expect(report.config_version).toBe(2);
    expect(report.primary_metric_id).toBe(seeded.metricId);
    expect(report.computed_at).toEqual(expect.any(String));
    expect(report.day_range).toEqual({ start: day, end: day });

    expect(report.variants).toHaveLength(2);
    expect(report.variants.map((variant) => variant.key).sort()).toEqual([
      "control",
      "treatment",
    ]);
    for (const variant of report.variants) {
      expect(variant.metrics).toHaveLength(1);
      expect(variant.metrics[0]).toMatchObject({
        metric_id: seeded.metricId,
        name: "Conversion",
        aggregation: "rate",
        is_primary: true,
      });
    }
    expect(reportTotals(report)).toEqual({ numerator: 25, denominator: 25 });

    const exported = await server.request("/v1/tenant/export", {
      headers: { cookie: server.cookie! },
    });
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-type")).toContain("application/gzip");
    expect(exported.headers.get("content-disposition")).toContain("attachment");
    expect(exported.headers.get("content-disposition")).toContain(
      "trafficlab-export.tar.gz",
    );

    const compressed = new Uint8Array(await exported.arrayBuffer());
    expect(compressed.byteLength).toBeGreaterThan(0);
    // Gzip magic: the archive is really compressed, not an empty 200 body.
    expect(Array.from(compressed.subarray(0, 2))).toEqual([0x1f, 0x8b]);

    const body = new Response(compressed).body;
    expect(body).not.toBeNull();
    const tar = new Uint8Array(
      await new Response(
        body!.pipeThrough(new DecompressionStream("gzip")),
      ).arrayBuffer(),
    );
    expect(tar.byteLength).toBeGreaterThan(0);
  });

  it("counts a re-sent event_id batch at most once", async () => {
    const seeded = await seedRunningExperiment();
    const events = makeEvents(seeded.experimentId, 4, "idem");

    const first = await ingest(events);
    expect(first.accepted).toBe(4);

    // Let the first batch land before re-sending it, so the duplicate would be
    // observable as extra counts if the dedup claim failed.
    await server.waitFor(
      async () => {
        const current = await server.action<Report>("report.get", {
          experiment_id: seeded.experimentId,
        });
        const totals = reportTotals(current);
        return totals.numerator === 2 && totals.denominator === 2
          ? current
          : null;
      },
      { description: "first event batch rollups" },
    );

    const duplicate = await ingest(events);
    expect(duplicate).toEqual({
      accepted: 4,
      invalid: 0,
      invalid_samples: [],
    });

    // FIFO marker event: once it is aggregated, the duplicate message ahead of
    // it has necessarily been consumed too, so the assertion below is not a
    // race. It adds one purchase numerator and no exposure denominator.
    const marker = {
      event_id: "idem-marker",
      unit_id: "idem-marker-unit",
      experiment_id: seeded.experimentId,
      event_name: "purchase",
      ts: Date.now(),
      props: { value: 99 },
    };
    const marked = await ingest([marker]);
    expect(marked.accepted).toBe(1);

    const report = await server.waitFor(
      async () => {
        const current = await server.action<Report>("report.get", {
          experiment_id: seeded.experimentId,
        });
        return reportTotals(current).numerator >= 3 ? current : null;
      },
      { description: "marker event to be consumed after the duplicate" },
    );

    // Correct: 2 purchases + marker = 3, exposures = 2.
    // A doubled duplicate would read 5 purchases / 4 exposures here.
    expect(reportTotals(report)).toEqual({ numerator: 3, denominator: 2 });
    // 4 original ids + 1 marker id; the re-sent ids claimed nothing new.
    expect(server.count("event_dedup")).toBe(5);
  });
});
