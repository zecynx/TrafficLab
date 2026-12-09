/**
 * Canonical dimension-set identity and persistence.
 *
 * A dimension set is the four-value tuple used to slice rollup facts. Ordinary
 * tuples are identified by the SHA-256 of their canonical JSON, so identical
 * tuples collapse without a query-before-insert. The reserved `__all__` set is
 * the overall aggregate and never collides with a tuple hash.
 */

import type { Database } from "../db/database";
import { dimensionSets } from "../db/schema";
import { ACTIVE_DIMENSIONS, type DimensionValues } from "./registry";

export const ALL_DIMENSION_SET_ID = "__all__";

export const ALL_DIMENSION_VALUES: DimensionValues = {
  device: "__all__",
  market: "__all__",
  category_l1: "__all__",
  intent_type: "__all__",
};

/** Registry keys in canonical (sorted) JSON order. */
const CANONICAL_KEYS = [...ACTIVE_DIMENSIONS].sort();

const encoder = new TextEncoder();

/**
 * Canonical JSON for a dimension tuple: only the four active keys, in sorted
 * order. Stable regardless of the input object's key order.
 */
export function canonicalDimensionJson(values: DimensionValues): string {
  const canonical: Record<string, string> = {};
  for (const key of CANONICAL_KEYS) canonical[key] = values[key];
  return JSON.stringify(canonical);
}

/** Lowercase hex SHA-256 of the canonical JSON, via Web Crypto. */
export async function dimensionSetId(values: DimensionValues): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    encoder.encode(canonicalDimensionJson(values)),
  );
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function setRow(id: string, dimensionsJson: string, values: DimensionValues) {
  return {
    id,
    dimensionsJson,
    device: values.device,
    market: values.market,
    categoryL1: values.category_l1,
    intentType: values.intent_type,
  };
}

/** Insert the reserved `__all__` overall set once. */
export async function ensureAllDimensionSet(db: Database): Promise<void> {
  await db
    .insert(dimensionSets)
    .values(setRow(ALL_DIMENSION_SET_ID, "{}", ALL_DIMENSION_VALUES))
    .onConflictDoNothing();
}

/** Insert every unique tuple in `values`, skipping rows that already exist. */
export async function ensureDimensionSets(
  db: Database,
  values: DimensionValues[],
): Promise<void> {
  // Dedupe on canonical JSON before doing any hashing; identical tuples
  // produce identical ids by construction.
  const unique = new Map<string, DimensionValues>();
  for (const tuple of values) {
    const json = canonicalDimensionJson(tuple);
    if (!unique.has(json)) unique.set(json, tuple);
  }

  for (const [json, tuple] of unique) {
    const id = await dimensionSetId(tuple);
    await db
      .insert(dimensionSets)
      .values(setRow(id, json, tuple))
      .onConflictDoNothing();
  }
}
