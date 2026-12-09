#!/usr/bin/env node
/**
 * Keep `@trafficlab/core` platform-neutral.
 *
 * The core package is consumed by both the Cloudflare Worker adapter and the
 * Node + SQLite server. It must never import a Cloudflare binding, a D1 driver,
 * or call D1-specific batch/raw-SQL helpers. This script recursively scans the
 * core sources (or a directory passed as argv[2], used by the tests) and exits
 * non-zero with `file:line` for every violation.
 *
 * Usage: node scripts/check-core-boundary.mjs [directory]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DIR = join(root, "packages", "core", "src");

/** Forbidden constructs and why they break platform neutrality. */
const FORBIDDEN = [
  { pattern: /@cloudflare\//, reason: "Cloudflare package import" },
  { pattern: /cloudflare:workers/, reason: "Cloudflare runtime import" },
  { pattern: /drizzle-orm\/d1/, reason: "D1 driver import" },
  { pattern: /db\.batch\(/, reason: "D1-only batch call" },
  { pattern: /\.run\(sql/, reason: "D1-only raw SQL run" },
  { pattern: /\.all\(sql/, reason: "D1-only raw SQL all" },
];

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

/**
 * Remove comments while preserving string contents, so an import or call in
 * code is still flagged but the same text inside a comment is ignored.
 * This is a small scanner, not a full parser; it handles `//`, block comments,
 * and the three JavaScript string forms well enough for a boundary scan.
 */
function stripComments(source) {
  let out = "";
  let quote = null;
  let escaped = false;
  let inBlockComment = false;
  let inLineComment = false;

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (char === "\n") {
        inLineComment = false;
        out += char;
      }
      continue;
    }

    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      } else if (char === "\n") {
        out += char;
      }
      continue;
    }

    if (quote !== null) {
      out += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      out += char;
      continue;
    }

    out += char;
  }

  return out;
}

function collectFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(path));
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf(".")))) {
      files.push(path);
    }
  }
  return files;
}

function scanFile(path, displayPath, violations) {
  const code = stripComments(readFileSync(path, "utf8"));
  const lines = code.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const rule of FORBIDDEN) {
      if (!rule.pattern.test(line)) continue;
      const match = line.match(rule.pattern);
      violations.push({
        file: displayPath,
        line: index + 1,
        reason: rule.reason,
        snippet: match === null ? line.trim() : match[0],
      });
    }
  }
}

const target = process.argv[2] === undefined ? DEFAULT_DIR : resolve(process.argv[2]);
let stat;
try {
  stat = statSync(target);
} catch (error) {
  console.error(`check-core-boundary: cannot read ${target}: ${error.message}`);
  process.exit(1);
}
if (!stat.isDirectory()) {
  console.error(`check-core-boundary: ${target} is not a directory`);
  process.exit(1);
}

const violations = [];
let files;
try {
  files = collectFiles(target);
} catch (error) {
  console.error(`check-core-boundary: cannot scan ${target}: ${error.message}`);
  process.exit(1);
}

for (const file of files) {
  const displayPath = relative(process.cwd(), file) || file;
  scanFile(file, displayPath, violations);
}

if (violations.length > 0) {
  console.error(`check-core-boundary: ${violations.length} forbidden construct(s) in ${target}`);
  for (const violation of violations) {
    console.error(`  ${violation.file}:${violation.line}  ${violation.reason} (matched "${violation.snippet}")`);
  }
  console.error("Core must stay platform-neutral: no Cloudflare imports, D1 driver, or D1 raw-SQL helpers.");
  process.exit(1);
}

console.log(`check-core-boundary: OK (${files.length} file(s) scanned in ${relative(process.cwd(), target) || target})`);
