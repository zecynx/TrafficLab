import {
  experimentMetrics,
  experiments,
  layers,
  metricDefinitions,
  tenants,
  variants,
} from "../../src/db/schema";
import type { Database } from "../../src/db/database";

/**
 * Minimum FK-complete seed for dimensional fact tests: a tenant, a layer, a
 * running 50/50 experiment, its control/treatment variants, one primary rate
 * metric, and the experiment-metric attachment. Mirrors the seed shape in
 * `test/reports.test.ts`.
 */
export interface DimensionFixture {
  tenantId: string;
  layerId: string;
  experimentId: string;
  metricId: string;
  controlKey: "control";
  treatmentKey: "treatment";
}

const TENANT_ID = "tenant-dimension";
const LAYER_ID = "layer-dimension";
const EXPERIMENT_ID = "experiment-dimension";
const METRIC_ID = "metric-dimension-click";

export async function seedDimensionFixture(db: Database): Promise<DimensionFixture> {
  await db.insert(tenants).values({ id: TENANT_ID, name: "Dimension tenant" });
  await db.insert(layers).values({
    id: LAYER_ID,
    tenantId: TENANT_ID,
    name: "Dimension ranking",
    salt: "1a2b3c4d5e6f7081",
  });
  await db.insert(experiments).values({
    id: EXPERIMENT_ID,
    tenantId: TENANT_ID,
    layerId: LAYER_ID,
    name: "Dimension experiment",
    status: "running",
    rangeStart: 0,
    rangeEnd: 10_000,
    unallocated: "control",
    createdBy: "user-dimension",
  });
  await db.insert(variants).values([
    {
      id: "variant-dimension-control",
      experimentId: EXPERIMENT_ID,
      key: "control",
      name: "Control",
      payload: { ranking: "baseline" },
      subStart: 0,
      subEnd: 5_000,
      isControl: true,
    },
    {
      id: "variant-dimension-treatment",
      experimentId: EXPERIMENT_ID,
      key: "treatment",
      name: "Treatment",
      payload: { ranking: "personalized" },
      subStart: 5_000,
      subEnd: 10_000,
      isControl: false,
    },
  ]);
  await db.insert(metricDefinitions).values({
    id: METRIC_ID,
    tenantId: TENANT_ID,
    name: "Click rate",
    eventName: "click",
    aggregation: "rate",
    direction: "higher_better",
    isGuardrail: false,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });
  await db.insert(experimentMetrics).values({
    id: "em-dimension-click",
    experimentId: EXPERIMENT_ID,
    metricId: METRIC_ID,
    isPrimary: true,
    createdAt: new Date("2026-01-02T00:00:00Z"),
  });

  return {
    tenantId: TENANT_ID,
    layerId: LAYER_ID,
    experimentId: EXPERIMENT_ID,
    metricId: METRIC_ID,
    controlKey: "control",
    treatmentKey: "treatment",
  };
}
