import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "check-core-boundary.mjs");
const tempDirs = [];

function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), "core-boundary-"));
  tempDirs.push(dir);
  for (const [name, contents] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  return dir;
}

function run(dir) {
  try {
    const stdout = execFileSync(process.execPath, [script, dir], { encoding: "utf8" });
    return { status: 0, output: stdout };
  } catch (error) {
    return { status: error.status ?? 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

test("passes a platform-neutral fixture", () => {
  const dir = fixture({
    "index.ts": 'import { hash } from "./bucketing.js";\nexport const run = (id: string) => hash(id);\n',
    "nested/comment.ts": '// import "cloudflare:workers" is forbidden but this is a comment\nexport const value = 1;\n',
  });
  const result = run(dir);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /check-core-boundary: OK/);
});

test("fails a file importing cloudflare:workers and reports file:line", () => {
  const dir = fixture({
    "adapter.ts": 'const x = 1;\nimport type { Env } from "cloudflare:workers";\nexport type { Env };\n',
  });
  const result = run(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /adapter\.ts:2/);
  assert.match(result.output, /Cloudflare runtime import/);
});

test("fails a file importing @cloudflare/*, drizzle-orm/d1, or db.batch(", () => {
  const dir = fixture({
    "db.ts": 'import { drizzle } from "drizzle-orm/d1";\nimport { thing } from "@cloudflare/workers-types";\nexport const go = (db: any) => db.batch([thing]);\n',
  });
  const result = run(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /db\.ts:1/);
  assert.match(result.output, /db\.ts:2/);
  assert.match(result.output, /db\.ts:3/);
});

test("fails D1 raw-SQL .run(sql and .all(sql helpers", () => {
  const dir = fixture({
    "raw.ts": "export const a = (db: any, sql: any) => db.run(sql);\nexport const b = (db: any, sql: any) => db.all(sql);\n",
  });
  const result = run(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /raw\.ts:1/);
  assert.match(result.output, /raw\.ts:2/);
});

test("reports every offending file recursively", () => {
  const dir = fixture({
    "a/one.ts": 'import { x } from "cloudflare:workers";\nexport { x };\n',
    "a/b/two.ts": "export const x = (db: any) => db.batch([]);\n",
  });
  const result = run(dir);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /a\/one\.ts:1/);
  assert.match(result.output, /a\/b\/two\.ts:1/);
});
