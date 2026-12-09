/**
 * The four active categorical dimensions for Phase 1 measurement.
 *
 * Registry order is the reporting order and must match `ACTIVE_DIMENSIONS`.
 */

export const ACTIVE_DIMENSIONS = ["device", "market", "category_l1", "intent_type"] as const;

export type ActiveDimension = (typeof ACTIVE_DIMENSIONS)[number];

/** Placeholder for missing, empty, or invalid dimension values. */
export const UNKNOWN_DIMENSION_VALUE = "__unknown__";

export interface DimensionDefinition {
  key: ActiveDimension;
  label: string;
  kind: "categorical";
  source: "request_context";
  cardinality: "low" | "medium";
  status: "active";
}

export const DIMENSION_REGISTRY: readonly DimensionDefinition[] = [
  { key: "device", label: "Device", kind: "categorical", source: "request_context", cardinality: "low", status: "active" },
  { key: "market", label: "Market", kind: "categorical", source: "request_context", cardinality: "low", status: "active" },
  {
    key: "category_l1",
    label: "Category L1",
    kind: "categorical",
    source: "request_context",
    cardinality: "medium",
    status: "active",
  },
  {
    key: "intent_type",
    label: "Intent type",
    kind: "categorical",
    source: "request_context",
    cardinality: "medium",
    status: "active",
  },
];

export type DimensionValues = Record<ActiveDimension, string>;
