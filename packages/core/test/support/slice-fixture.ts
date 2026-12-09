import {
  ALL_DIMENSION_SET_ID,
  UNKNOWN_DIMENSION_VALUE,
  dimensionSetId,
  ensureAllDimensionSet,
  ensureDimensionSets,
  writeRollupFacts,
  type DimensionValues,
} from "../../src/dimensions";
import type { Database } from "../../src/db/database";
import { seedDimensionFixture } from "./dimension-fixture";

/**
 * Dimensional slice fixture: reuses `seedDimensionFixture` for the FK-complete
 * tenant/layer/experiment/variants/metric, then seeds three dimension tuples
 * (`mobile`, `tablet`, and an all-`__unknown__` tuple) plus one reserved
 * `__all__` backfill fact.
 *
 * Fact shape follows ruling R4: for the primary rate metric, `eventCount` and
 * `exposureCount` both equal the exposure denominator, so data-quality event
 * totals are exactly the exposure totals.
 *
 * Arithmetic (all on 2026-12-08, source `ingest`):
 *   mobile:    control 400 exp / 80 num, treatment 180 exp / 45 num → n 580
 *   tablet:    control  10 exp /  1 num, treatment  10 exp /  1 num → n  20
 *   __unknown__: control 100 exp / 20 num, treatment 100 exp / 20 num → n 200
 *   __all__:   one `batch-1` fact (numerator 500, denominator 1000,
 *              eventCount 0) that must never leak into slice values.
 *
 * Total dimension-fact events = 800; unknown = 200 → missing rate 0.25.
 */

const DAY = "2026-12-08";

const MOBILE: DimensionValues = {
  device: "mobile",
  market: "us",
  category_l1: "digital",
  intent_type: "target_finding",
};

const TABLET: DimensionValues = {
  device: "tablet",
  market: "us",
  category_l1: "digital",
  intent_type: "target_finding",
};

const ALL_UNKNOWN: DimensionValues = {
  device: UNKNOWN_DIMENSION_VALUE,
  market: UNKNOWN_DIMENSION_VALUE,
  category_l1: UNKNOWN_DIMENSION_VALUE,
  intent_type: UNKNOWN_DIMENSION_VALUE,
};

export interface SliceFixture {
  tenantId: string;
  experimentId: string;
  metricId: string;
  controlKey: "control";
  treatmentKey: "treatment";
}

export async function seedSliceFixture(db: Database): Promise<SliceFixture> {
  const base = await seedDimensionFixture(db);

  await ensureAllDimensionSet(db);
  await ensureDimensionSets(db, [MOBILE, TABLET, ALL_UNKNOWN]);

  const [mobileSetId, tabletSetId, unknownSetId] = await Promise.all([
    dimensionSetId(MOBILE),
    dimensionSetId(TABLET),
    dimensionSetId(ALL_UNKNOWN),
  ]);

  const ingestFact = (
    variantKey: string,
    dimensionSetId: string,
    exposure: number,
    numerator: number,
  ) => ({
    experimentId: base.experimentId,
    variantKey,
    metricId: base.metricId,
    day: DAY,
    source: "ingest",
    dimensionSetId,
    numerator,
    denominator: exposure,
    sumSquares: 0,
    eventCount: exposure,
    exposureCount: exposure,
    triggeredCount: 0,
  });

  await writeRollupFacts(
    db,
    [
      ingestFact(base.controlKey, mobileSetId, 400, 80),
      ingestFact(base.treatmentKey, mobileSetId, 180, 45),
      ingestFact(base.controlKey, tabletSetId, 10, 1),
      ingestFact(base.treatmentKey, tabletSetId, 10, 1),
      ingestFact(base.controlKey, unknownSetId, 100, 20),
      ingestFact(base.treatmentKey, unknownSetId, 100, 20),
    ],
    "add",
  );

  // Reserved overall fact from a backfill batch: excluded from slice values and
  // counted by `backfill_facts_excluded`.
  await writeRollupFacts(
    db,
    [
      {
        experimentId: base.experimentId,
        variantKey: base.controlKey,
        metricId: base.metricId,
        day: DAY,
        source: "batch-1",
        dimensionSetId: ALL_DIMENSION_SET_ID,
        numerator: 500,
        denominator: 1000,
        sumSquares: 0,
        eventCount: 0,
        exposureCount: 0,
        triggeredCount: 0,
      },
    ],
    "add",
  );

  return {
    tenantId: base.tenantId,
    experimentId: base.experimentId,
    metricId: base.metricId,
    controlKey: base.controlKey,
    treatmentKey: base.treatmentKey,
  };
}
