#!/usr/bin/env node
/**
 * Fail fast when a release tag does not match the published package versions.
 *
 * Usage: node scripts/check-release-versions.mjs v0.2.0
 *
 * `vX.Y.Z` is the release contract: the tag (minus the `v`) must equal the
 * version of every package the tag publishes (`@trafficlab/sdk` and
 * `@trafficlab/mcp`). Private workspace packages are not checked: their
 * versions are bookkeeping only and never reach npm.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Packages published to npm; the tag must match each one exactly. */
const PUBLISHED_PACKAGES = [
  { name: "@trafficlab/sdk", dir: "packages/sdk" },
  { name: "@trafficlab/mcp", dir: "packages/mcp" },
];

const TAG_PATTERN = /^v\d+\.\d+\.\d+$/;

function fail(message) {
  console.error(`check-release-versions: ${message}`);
  process.exit(1);
}

function readVersion(dir) {
  const path = join(root, dir, "package.json");
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(`cannot read ${path}: ${error.message}`);
  }
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    fail(`${path} has no version`);
  }
  return manifest.version;
}

const tag = process.argv[2];
if (tag === undefined || tag.length === 0) {
  fail("missing release tag, usage: node scripts/check-release-versions.mjs v0.2.0");
}
if (!TAG_PATTERN.test(tag)) {
  fail(`tag "${tag}" must look like vX.Y.Z`);
}

const expected = tag.slice(1);
const mismatches = [];
for (const pkg of PUBLISHED_PACKAGES) {
  const actual = readVersion(pkg.dir);
  if (actual !== expected) {
    mismatches.push(`${pkg.name}: expected ${expected}, found ${actual}`);
  }
}

if (mismatches.length > 0) {
  console.error(
    `check-release-versions: tag ${tag} does not match published packages:\n  ${mismatches.join("\n  ")}`,
  );
  process.exit(1);
}

console.log(
  `check-release-versions: ${tag} matches ${PUBLISHED_PACKAGES.map((pkg) => pkg.name).join(", ")}`,
);
