import { createHash } from "node:crypto";

export const QUERY_IDENTITY_VERSION = 1;

export function normalizeQuery(value) {
  if (typeof value !== "string") throw new TypeError("query must be a string");
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function queryHash(value) {
  return createHash("sha256").update(normalizeQuery(value), "utf8").digest("hex");
}
