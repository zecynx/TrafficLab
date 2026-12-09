import fs from "node:fs";
import { buildDemoSeedSql } from "../src/demo/seed-sql";

async function main(): Promise<void> {
  const flagIndex = process.argv.indexOf("--out");
  const out = flagIndex === -1 ? undefined : process.argv[flagIndex + 1];

  if (out === undefined || out.length === 0) {
    console.error("Usage: demo:seed-sql -- --out <path>");
    process.exit(1);
  }

  const sql = await buildDemoSeedSql();
  fs.writeFileSync(out, sql);
  console.log(`Wrote demo seed SQL to ${out}`);
}

await main();
