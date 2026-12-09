export {
  ACTIVE_DIMENSIONS,
  DIMENSION_REGISTRY,
  UNKNOWN_DIMENSION_VALUE,
  type ActiveDimension,
  type DimensionDefinition,
  type DimensionValues,
} from "./registry";
export { extractDimensionValues } from "./extract";
export {
  ALL_DIMENSION_SET_ID,
  ALL_DIMENSION_VALUES,
  canonicalDimensionJson,
  dimensionSetId,
  ensureAllDimensionSet,
  ensureDimensionSets,
} from "./sets";
export {
  ROLLUP_FACTS_PER_STATEMENT,
  writeRollupFacts,
  type RollupFactContribution,
} from "./facts";
export type { EventContext } from "../ports";
