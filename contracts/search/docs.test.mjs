import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const searchDir = dirname(fileURLToPath(import.meta.url));
const rootDir = join(searchDir, "..", "..");

const docs = {
  "README.md": join(searchDir, "README.md"),
  "api-examples.md": join(searchDir, "api-examples.md"),
  "migration-compatibility.md": join(searchDir, "migration-compatibility.md"),
};

// Controller decision R6: these terms must appear collectively across the
// three docs, not in every individual file.
const requiredTerms = [
  "query_type",
  "intent_type",
  "external_query_id",
  "props",
  "context",
  "query_set_id",
  "tenant_id",
  "pre_registered",
  "holdout mode",
  "must match",
  "relevance_coverage",
  "online_coverage",
  "assignment.resolve",
  "analysisPlan.approve",
  "redacted",
  "rollback",
];

const indexedArtifacts = [
  "query-identity.md",
  "context-envelope.mjs",
  "dimension-taxonomy.mjs",
  "query-set.mjs",
  "analysis-plan.mjs",
  "qj-relevance.mjs",
  "api-examples.md",
  "migration-compatibility.md",
];

function read(path) {
  return readFileSync(path, "utf8");
}

test("all three contract docs exist and are non-empty", () => {
  for (const [name, path] of Object.entries(docs)) {
    assert.ok(existsSync(path), `${name} must exist at ${path}`);
    assert.ok(read(path).trim().length > 0, `${name} must not be empty`);
  }
});

test("docs collectively cover the required contract terms", () => {
  const combined = Object.values(docs).map(read).join("\n");

  for (const term of requiredTerms) {
    assert.ok(
      combined.includes(term),
      `contract docs must mention "${term}" somewhere`,
    );
  }
});

test("contract README indexes every Phase 0 artifact family", () => {
  const readme = read(docs["README.md"]);

  for (const artifact of indexedArtifacts) {
    assert.ok(
      readme.includes(artifact),
      `README.md must link or name ${artifact}`,
    );
  }
});

test("analysis design doc is committed", () => {
  const designDoc = join(
    rootDir,
    "docs",
    "superpowers",
    "specs",
    "2026-12-08-search-experiment-analysis-design.md",
  );

  assert.ok(existsSync(designDoc), `design doc must exist at ${designDoc}`);
});

test("root package.json exposes test:contracts", () => {
  const packageJson = JSON.parse(read(join(rootDir, "package.json")));

  assert.equal(
    typeof packageJson.scripts?.["test:contracts"],
    "string",
    "package.json scripts must include test:contracts",
  );
});

test("CI runs the contract test suite", () => {
  const ci = read(join(rootDir, ".github", "workflows", "ci.yml"));

  assert.ok(
    ci.includes("pnpm test:contracts"),
    "ci.yml must run pnpm test:contracts",
  );
});
