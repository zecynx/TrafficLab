/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { handleQjSync } from "../src/cron/qj-sync";
import { encryptCredential } from "../src/crypto/credential";
import { createDb } from "../src/db/client";
import {
  experimentLinks,
  experiments,
  layers,
  linkConfigs,
  qjRounds,
  tenants,
  type QjRoundStatus,
} from "../src/db/schema";
import type { Env } from "../src/env";
import worker from "../src/index";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const CREDENTIAL_KEY = "11".repeat(32);
const QJ_TOKEN = "qj_sync_secret_token";
const QJ_ENDPOINT = "https://qj.example.com";

const METRICS = {
  overall: { ndcg: { "10": 0.83 } },
  by_category: [{ category: "apparel", ndcg: { "10": 0.8 } }],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type RouteHandler = () => Response | Promise<Response>;

/** Stub fetch by pathname; an unknown route is a test bug. */
function stubQj(routes: Record<string, RouteHandler>) {
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
      const path = new URL(String(input)).pathname;
      const handler = routes[path];
      if (handler === undefined) {
        throw new Error(`unexpected QueryJudge request: ${path}`);
      }
      return handler();
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

interface SeededRound {
  qjRoundId: string | null;
  status?: QjRoundStatus;
  batch?: number;
  variantKey?: string;
}

/**
 * Seed one running experiment with a token-bearing QueryJudge link and its
 * tracking rows. The cron resolves endpoint/token through
 * experimentLinks.linkId and the owning tenant.
 */
async function seedRounds(
  rounds: SeededRound[],
): Promise<{ tenantId: string; experimentId: string }> {
  const tenantId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: `Tenant ${tenantId}` });

  const layerId = crypto.randomUUID();
  await db.insert(layers).values({
    id: layerId,
    tenantId,
    name: `Layer ${layerId}`,
    salt: "0123456789abcdef",
  });

  const experimentId = crypto.randomUUID();
  await db.insert(experiments).values({
    id: experimentId,
    tenantId,
    layerId,
    name: "QJ sync experiment",
    status: "running",
    rangeStart: 0,
    rangeEnd: 10_000,
    createdBy: crypto.randomUUID(),
  });

  const linkId = crypto.randomUUID();
  await db.insert(linkConfigs).values({
    id: linkId,
    tenantId,
    type: "queryjudge",
    name: "QueryJudge",
    endpoint: QJ_ENDPOINT,
    tokenCiphertext: await encryptCredential(CREDENTIAL_KEY, QJ_TOKEN),
  });
  await db.insert(experimentLinks).values({
    experimentId,
    linkId,
    qjEnabled: true,
    qjQueriesCsv: "text\nred shoes\n",
  });

  for (const [index, round] of rounds.entries()) {
    await db.insert(qjRounds).values({
      id: crypto.randomUUID(),
      experimentId,
      variantKey: round.variantKey ?? `variant-${index}`,
      batch: round.batch ?? 1,
      qjRoundId: round.qjRoundId,
      qjProjectId: "proj-1",
      status: round.status ?? "rating",
    });
  }

  return { tenantId, experimentId };
}

async function rowByRoundId(roundId: string) {
  const [row] = await db
    .select()
    .from(qjRounds)
    .where(eq(qjRounds.qjRoundId, roundId));
  return row;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

beforeEach(async () => {
  await db.delete(qjRounds);
  await db.delete(experimentLinks);
  await db.delete(linkConfigs);
  await db.delete(experiments);
  await db.delete(layers);
  await db.delete(tenants);
  testEnv.CREDENTIAL_KEY = CREDENTIAL_KEY;
});

afterEach(() => {
  delete testEnv.CREDENTIAL_KEY;
  vi.unstubAllGlobals();
});

describe("qj sync", () => {
  it("pulls metrics and marks a finished round done while an in-flight round stays rating", async () => {
    await seedRounds([
      { qjRoundId: "round-done" },
      { qjRoundId: "round-rating", variantKey: "in-flight" },
    ]);

    const fetchMock = stubQj({
      "/api/rounds/round-done/progress": () =>
        jsonResponse({ status: "done", total: 1, pending: 0, llm: {} }),
      "/api/rounds/round-done/metrics": () => jsonResponse(METRICS),
      "/api/rounds/round-rating/progress": () =>
        jsonResponse({ status: "rating", total: 1, pending: 1, llm: {} }),
    });

    await handleQjSync(testEnv);

    const done = await rowByRoundId("round-done");
    expect(done?.status).toBe("done");
    expect(done?.metrics).toEqual(METRICS);
    expect(done?.error).toBeNull();

    const rating = await rowByRoundId("round-rating");
    expect(rating?.status).toBe("rating");
    expect(rating?.metrics).toBeNull();

    // Credentials stay in memory: the token only travels as the Bearer header.
    for (const [, init] of fetchMock.mock.calls) {
      expect(
        (init?.headers as Record<string, string> | undefined)?.authorization,
      ).toBe(`Bearer ${QJ_TOKEN}`);
    }
  });

  it("marks a round failed when QueryJudge reports the round as deleted (404)", async () => {
    await seedRounds([{ qjRoundId: "round-deleted" }]);

    stubQj({
      "/api/rounds/round-deleted/progress": () =>
        jsonResponse({ error: "round not found" }, 404),
    });

    await handleQjSync(testEnv);

    const row = await rowByRoundId("round-deleted");
    expect(row?.status).toBe("failed");
    expect(row?.error).toContain("HTTP 404");
    expect(row?.error).not.toContain(QJ_TOKEN);
  });

  it("keeps a round rating and records the error summary when QueryJudge is unreachable, without blocking other rows", async () => {
    await seedRounds([
      { qjRoundId: "round-offline" },
      { qjRoundId: "round-online", variantKey: "online" },
    ]);

    stubQj({
      "/api/rounds/round-offline/progress": () => {
        throw new TypeError("fetch failed");
      },
      "/api/rounds/round-online/progress": () =>
        jsonResponse({ status: "done", total: 1, pending: 0, llm: {} }),
      "/api/rounds/round-online/metrics": () => jsonResponse(METRICS),
    });

    await handleQjSync(testEnv);

    const offline = await rowByRoundId("round-offline");
    expect(offline?.status).toBe("rating");
    expect(offline?.error).toContain("QueryJudge could not be reached");
    expect(offline?.error).not.toContain(QJ_TOKEN);

    // The sweep continues: a transient failure on one row is retried next run,
    // while the healthy row completes in this run.
    const online = await rowByRoundId("round-online");
    expect(online?.status).toBe("done");
    expect(online?.metrics).toEqual(METRICS);
  });

  it("keeps consecutive network failures as an accumulated error summary", async () => {
    await seedRounds([{ qjRoundId: "round-flaky" }]);

    stubQj({
      "/api/rounds/round-flaky/progress": () => {
        throw new TypeError("fetch failed");
      },
    });

    await handleQjSync(testEnv);
    const first = await rowByRoundId("round-flaky");
    expect(first?.status).toBe("rating");

    await handleQjSync(testEnv);
    const second = await rowByRoundId("round-flaky");
    expect(second?.status).toBe("rating");
    expect(second?.error).toContain("QueryJudge could not be reached");
    expect(second?.error).toContain("previous");
  });

  it("tracks rows from different batches independently", async () => {
    await seedRounds([
      { qjRoundId: "round-batch-1", batch: 1 },
      { qjRoundId: "round-batch-2", batch: 2, variantKey: "batch-two" },
    ]);

    stubQj({
      "/api/rounds/round-batch-1/progress": () =>
        jsonResponse({ status: "done", total: 1, pending: 0, llm: {} }),
      "/api/rounds/round-batch-1/metrics": () => jsonResponse(METRICS),
      "/api/rounds/round-batch-2/progress": () =>
        jsonResponse({ error: "round not found" }, 404),
    });

    await handleQjSync(testEnv);

    const batchOne = await rowByRoundId("round-batch-1");
    expect(batchOne?.batch).toBe(1);
    expect(batchOne?.status).toBe("done");
    expect(batchOne?.metrics).toEqual(METRICS);

    const batchTwo = await rowByRoundId("round-batch-2");
    expect(batchTwo?.batch).toBe(2);
    expect(batchTwo?.status).toBe("failed");
  });

  it("confirms a creating row as rating once QueryJudge reports rating", async () => {
    await seedRounds([{ qjRoundId: "round-creating", status: "creating" }]);

    stubQj({
      "/api/rounds/round-creating/progress": () =>
        jsonResponse({ status: "rating", total: 1, pending: 1, llm: {} }),
    });

    await handleQjSync(testEnv);

    const row = await rowByRoundId("round-creating");
    expect(row?.status).toBe("rating");
    expect(row?.error).toBeNull();
  });

  it("self-heals a creating row that never received a QueryJudge round id", async () => {
    await seedRounds([{ qjRoundId: null, status: "creating" }]);

    stubQj({});

    await handleQjSync(testEnv);

    const rows = await db.select().from(qjRounds);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("failed");
    expect(rows[0]?.error).toContain("round id");
  });

  it("runs through the worker's scheduled handler for the qj-sync cron", async () => {
    await seedRounds([{ qjRoundId: "round-scheduled" }]);

    stubQj({
      "/api/rounds/round-scheduled/progress": () =>
        jsonResponse({ status: "done", total: 1, pending: 0, llm: {} }),
      "/api/rounds/round-scheduled/metrics": () => jsonResponse(METRICS),
    });

    const pending: Promise<unknown>[] = [];
    const controller = {
      scheduledTime: Date.now(),
      cron: "23,53 * * * *",
      noRetry() {},
    } as unknown as ScheduledController;
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    worker.scheduled(controller, testEnv, ctx);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    const row = await rowByRoundId("round-scheduled");
    expect(row?.status).toBe("done");
    expect(row?.metrics).toEqual(METRICS);
  });
});
