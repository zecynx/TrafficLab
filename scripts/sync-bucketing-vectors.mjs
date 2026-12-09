#!/usr/bin/env node
/**
 * Generate the platform-neutral bucketing vector module from the frozen
 * published JSON artifact.
 *
 * `bucketing-vectors/v1.json` is the cross-language contract; the runtime must
 * not read it from disk at runtime (the Workers test/runtime filesystem is
 * read-only and the bundle ships as a module), so this script inlines it as a
 * typed const. Output is deterministic: same JSON in, same file out.
 *
 * CI runs this and asserts `git diff --exit-code` on the generated file, so a
 * change to the vectors must be committed together with the regenerated module.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inputPath = path.join(repoRoot, "bucketing-vectors", "v1.json");
const outputPath = path.join(
  repoRoot,
  "packages",
  "core",
  "src",
  "bucketing",
  "vectors.ts",
);

const raw = JSON.parse(readFileSync(inputPath, "utf8"));
if (!Array.isArray(raw)) {
  throw new Error(`${inputPath} must contain a JSON array`);
}

for (const [index, vector] of raw.entries()) {
  if (
    typeof vector !== "object" ||
    vector === null ||
    typeof vector.unitId !== "string" ||
    typeof vector.layerId !== "string" ||
    typeof vector.salt !== "string" ||
    typeof vector.bucket !== "number" ||
    !Number.isInteger(vector.bucket) ||
    vector.bucket < 0 ||
    vector.bucket >= 10_000
  ) {
    throw new Error(`vector #${index} has an invalid shape: ${JSON.stringify(vector)}`);
  }
}

const header = [
  "// Generated from bucketing-vectors/v1.json; run scripts/sync-bucketing-vectors.mjs.",
  "// Do not edit by hand: CI regenerates this file and fails on any diff.",
].join("\n");

const body = `export const BUCKETING_VECTORS_V1 = ${JSON.stringify(raw, null, 2)} as const;\n`;

writeFileSync(outputPath, `${header}\n${body}`, "utf8");
console.log(`Wrote ${path.relative(repoRoot, outputPath)} (${raw.length} vectors)`);
