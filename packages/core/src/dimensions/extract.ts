/**
 * Extract the four active dimension values from an event's request context and
 * fallback props.
 *
 * Contract: context wins over `props`; every value is normalized like a query
 * (NFKC → trim → collapse whitespace → lowercase), capped at 64 code points,
 * and mapped to `UNKNOWN_DIMENSION_VALUE` when missing, empty, or invalid.
 * Raw query text is never returned here.
 */

import type { EventContext } from "../ports";
import { UNKNOWN_DIMENSION_VALUE, type DimensionValues } from "./registry";

const MAX_DIMENSION_VALUE_LENGTH = 64;

const DEVICE_VALUES: ReadonlySet<string> = new Set(["desktop", "mobile", "tablet", "unknown"]);

/** Normalize one candidate dimension value, or map it to `__unknown__`. */
function normalizeDimensionValue(value: unknown): string {
  if (typeof value !== "string") return UNKNOWN_DIMENSION_VALUE;
  const normalized = value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  // Array.from iterates by code point, so surrogate pairs stay intact.
  const truncated = Array.from(normalized).slice(0, MAX_DIMENSION_VALUE_LENGTH).join("");
  return truncated === "" ? UNKNOWN_DIMENSION_VALUE : truncated;
}

export function extractDimensionValues(event: {
  context?: EventContext;
  props?: Record<string, unknown>;
}): DimensionValues {
  const context = event.context ?? {};
  const props = event.props ?? {};

  const device = normalizeDimensionValue(context.device ?? props.device);
  const primaryIntent = Array.isArray(context.intent_types) ? context.intent_types[0] : undefined;

  return {
    device: DEVICE_VALUES.has(device) ? device : UNKNOWN_DIMENSION_VALUE,
    market: normalizeDimensionValue(context.market ?? props.market),
    category_l1: normalizeDimensionValue(context.category_id ?? props.category_l1 ?? props.category_id),
    intent_type: normalizeDimensionValue(primaryIntent ?? props.intent_type),
  };
}
