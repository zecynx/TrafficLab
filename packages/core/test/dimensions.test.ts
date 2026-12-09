import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { queryHash, normalizeQuery, QUERY_IDENTITY_VERSION } from "../src/query/identity";
import {
  ACTIVE_DIMENSIONS,
  DIMENSION_REGISTRY,
  extractDimensionValues,
  UNKNOWN_DIMENSION_VALUE,
} from "../src/dimensions";

const vectors = JSON.parse(
  readFileSync(new URL("../../../contracts/search/query-identity-vectors.json", import.meta.url), "utf8"),
) as { input: string; normalized: string; sha256: string }[];

describe("query identity port", () => {
  it("reproduces every Phase 0 vector", async () => {
    expect(QUERY_IDENTITY_VERSION).toBe(1);
    for (const vector of vectors) {
      expect(normalizeQuery(vector.input)).toBe(vector.normalized);
      await expect(queryHash(vector.input)).resolves.toBe(vector.sha256);
    }
  });
});

describe("dimension extraction", () => {
  it("has exactly the four active dimensions", () => {
    expect(ACTIVE_DIMENSIONS).toEqual(["device", "market", "category_l1", "intent_type"]);
    expect(DIMENSION_REGISTRY).toHaveLength(4);
  });

  it("prefers context and falls back to props, with __unknown__ for missing values", () => {
    expect(
      extractDimensionValues({
        context: { device: "mobile", market: "US", category_id: "Digital", intent_types: ["Target_Finding"] },
      }),
    ).toEqual({
      device: "mobile",
      market: "us",
      category_l1: "digital",
      intent_type: "target_finding",
    });
    expect(
      extractDimensionValues({ props: { device: "tablet", market: "cn", category_id: "Apparel" } }),
    ).toEqual({
      device: "tablet",
      market: "cn",
      category_l1: "apparel",
      intent_type: UNKNOWN_DIMENSION_VALUE,
    });
    expect(
      extractDimensionValues({ context: { device: "console" }, props: { market: 42 } }),
    ).toEqual({
      device: UNKNOWN_DIMENSION_VALUE,
      market: UNKNOWN_DIMENSION_VALUE,
      category_l1: UNKNOWN_DIMENSION_VALUE,
      intent_type: UNKNOWN_DIMENSION_VALUE,
    });
  });
});
