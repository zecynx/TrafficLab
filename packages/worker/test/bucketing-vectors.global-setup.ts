/**
 * Opt-in generator for the published bucketing test vectors.
 *
 * The Workers test runtime exposes a read-only virtual filesystem, so the test
 * file cannot write the repository-root artifact itself. Vitest global setup
 * runs in Node before the worker pool starts; `GEN_VECTORS=1 pnpm test` makes
 * this hook regenerate bucketing-vectors/v1.json from the same hash module the
 * verification tests use.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bucketFor } from "../src/bucketing/hash";

interface VectorInput {
  unitId: string;
  layerId: string;
  salt: string;
}

interface BucketingVector extends VectorInput {
  bucket: number;
}

const SALT_UI = "9f2c1a7b3d4e5f60";
const SALT_RANKING = "0a1b2c3d4e5f6071";
const SALT_RECALL = "deadbeefcafebabe";
const SALT_EDGE = "0123456789abcdef";

const LAYERS = [
  { layerId: "ui", salt: SALT_UI },
  { layerId: "ranking", salt: SALT_RANKING },
  { layerId: "召回", salt: SALT_RECALL },
  { layerId: "layer:edge", salt: SALT_EDGE },
] as const;

/**
 * Deterministic, hand-picked rows covering ASCII, Chinese, emoji, the empty
 * string edge, and unitIds that contain the separator colon. Three rows are
 * documented as worked examples in docs/bucketing-spec.md.
 */
const FIXED_INPUTS: VectorInput[] = [
  { unitId: "", layerId: "ui", salt: SALT_UI },
  { unitId: "user-42", layerId: "ui", salt: SALT_UI },
  { unitId: "user:42", layerId: "ui", salt: SALT_UI },
  { unitId: "用户-张三", layerId: "召回", salt: SALT_RECALL },
  { unitId: "中文_测试-2026", layerId: "召回", salt: SALT_RECALL },
  { unitId: "👩‍💻-alpha", layerId: "ui", salt: SALT_UI },
  { unitId: "🔥user🚀", layerId: "ranking", salt: SALT_RANKING },
  { unitId: "tenant:user:42", layerId: "ranking", salt: SALT_RANKING },
  { unitId: "a:b:c", layerId: "layer:edge", salt: SALT_EDGE },
  { unitId: "region:us:user:9001", layerId: "ui", salt: SALT_UI },
  { unitId: " leading-space", layerId: "ranking", salt: SALT_RANKING },
  { unitId: "trailing-space ", layerId: "ranking", salt: SALT_RANKING },
  { unitId: "0", layerId: "layer:edge", salt: SALT_EDGE },
  { unitId: "café", layerId: "召回", salt: SALT_RECALL },
  { unitId: "very-long-" + "x".repeat(200), layerId: "ui", salt: SALT_UI },
];

const ASCII_WORDS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "theta"];
const EMOJI = ["🚀", "🔥", "🎯", "🦊", "🧪", "🌍"];

/** Small deterministic PRNG so regenerating v1.json never churns the file. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomHex(rand: () => number, length: number): string {
  let out = "";
  while (out.length < length) out += Math.floor(rand() * 16).toString(16);
  return out.slice(0, length);
}

function buildInputs(): VectorInput[] {
  const inputs = [...FIXED_INPUTS];
  const rand = mulberry32(0x5eed1234);

  while (inputs.length < 100) {
    const kind = rand();
    let unitId: string;
    if (kind < 0.4) {
      unitId = `user-${Math.floor(rand() * 1_000_000_000)}`;
    } else if (kind < 0.6) {
      unitId = `用户-${Math.floor(rand() * 1_000_000)}`;
    } else if (kind < 0.75) {
      unitId = `${EMOJI[Math.floor(rand() * EMOJI.length)]}-${Math.floor(rand() * 1_000_000)}`;
    } else if (kind < 0.9) {
      unitId = `${ASCII_WORDS[Math.floor(rand() * ASCII_WORDS.length)]}:${Math.floor(rand() * 1_000_000)}`;
    } else {
      unitId = randomHex(rand, 1 + Math.floor(rand() * 32));
    }
    const layer = LAYERS[Math.floor(rand() * LAYERS.length)]!;
    inputs.push({ unitId, layerId: layer.layerId, salt: layer.salt });
  }

  return inputs;
}

export default async function setup(): Promise<void> {
  if (process.env.GEN_VECTORS !== "1") return;

  const vectors: BucketingVector[] = [];
  for (const input of buildInputs()) {
    vectors.push({ ...input, bucket: await bucketFor(input.unitId, input.layerId, input.salt) });
  }

  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../bucketing-vectors");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "v1.json"), `${JSON.stringify(vectors, null, 2)}\n`, "utf8");
}
