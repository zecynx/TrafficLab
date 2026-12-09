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

const EXPECTED_DEFINITIONS = {
  device: { label: "Device", cardinality: "low" },
  market: { label: "Market", cardinality: "low" },
  category_l1: { label: "Category L1", cardinality: "medium" },
  intent_type: { label: "Intent type", cardinality: "medium" },
} as const;

describe("dimension extraction", () => {
  it("has exactly the four active dimensions in registry order", () => {
    expect(ACTIVE_DIMENSIONS).toEqual(["device", "market", "category_l1", "intent_type"]);
    expect(DIMENSION_REGISTRY).toHaveLength(4);
    expect(DIMENSION_REGISTRY.map((definition) => definition.key)).toEqual([...ACTIVE_DIMENSIONS]);
  });

  it("fully describes every active dimension", () => {
    for (const definition of DIMENSION_REGISTRY) {
      const expected = EXPECTED_DEFINITIONS[definition.key];
      expect(definition.label).toBe(expected.label);
      expect(definition.label.trim()).not.toBe("");
      expect(definition.kind).toBe("categorical");
      expect(definition.source).toBe("request_context");
      expect(definition.cardinality).toBe(expected.cardinality);
      expect(definition.status).toBe("active");
    }
  });

  it("prefers context over props for every dimension", () => {
    expect(
      extractDimensionValues({
        context: { device: "mobile", market: "US", category_id: "Digital", intent_types: ["Target_Finding"] },
        props: { device: "tablet", market: "CN", category_l1: "Apparel", intent_type: "compare" },
      }),
    ).toEqual({
      device: "mobile",
      market: "us",
      category_l1: "digital",
      intent_type: "target_finding",
    });
  });

  it("falls back to props.category_l1 when no context category is present", () => {
    expect(extractDimensionValues({ props: { category_l1: "Apparel" } }).category_l1).toBe("apparel");
  });

  it("caps dimension values at 64 code points", () => {
    const values = extractDimensionValues({
      props: { market: "a".repeat(65), category_l1: "b".repeat(64) },
    });
    expect(values.market).toBe("a".repeat(64));
    expect(values.market).toHaveLength(64);
    expect(values.category_l1).toBe("b".repeat(64));
    expect(values.category_l1).toHaveLength(64);

    const emoji = "😀".repeat(65);
    const emojiValues = extractDimensionValues({ props: { intent_type: emoji } });
    expect(emojiValues.intent_type).toBe("😀".repeat(64));
    expect(Array.from(emojiValues.intent_type)).toHaveLength(64);
  });

  it("ignores a malformed non-array intent_types value", () => {
    const malformed = "target_finding" as unknown as string[];
    expect(
      extractDimensionValues({
        context: { intent_types: malformed },
        props: { intent_type: "compare" },
      }).intent_type,
    ).toBe("compare");
    expect(
      extractDimensionValues({ context: { intent_types: malformed } }).intent_type,
    ).toBe(UNKNOWN_DIMENSION_VALUE);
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
