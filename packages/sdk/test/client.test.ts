import { afterEach, describe, expect, it, vi } from "vitest";
import { bucketFor } from "../src/hash.js";
import { initTrafficLab, normalizeApiPrefix } from "../src/index.js";

const BASE_URL = "https://trafficlab.example.com";
const TOKEN = `tl_${"a".repeat(64)}`;
const LAYER_ID = "ui";
const SALT = "9f2c1a7b3d4e5f60";

interface ConfigVariant {
  key: string;
  subStart: number;
  subEnd: number;
  payload: unknown;
  isControl: boolean;
}

interface ConfigExperiment {
  id: string;
  name: string;
  status: string;
  rangeStart: number;
  rangeEnd: number;
  unallocated: "control" | "none";
  configVersion: number;
  variants: ConfigVariant[];
}

const config: {
  salt: string;
  experiments: ConfigExperiment[];
} = {
  salt: SALT,
  experiments: [
    {
      id: "exp-variants",
      name: "Variant split",
      status: "running",
      rangeStart: 5000,
      rangeEnd: 6000,
      unallocated: "control",
      configVersion: 7,
      variants: [
        {
          key: "control",
          subStart: 5000,
          subEnd: 5500,
          payload: { color: "blue" },
          isControl: true,
        },
        {
          key: "treatment",
          subStart: 5500,
          subEnd: 6000,
          payload: { color: "red" },
          isControl: false,
        },
      ],
    },
    {
      id: "exp-none",
      name: "None fallback",
      status: "running",
      rangeStart: 7000,
      rangeEnd: 8000,
      unallocated: "none",
      configVersion: 3,
      variants: [
        {
          key: "control",
          subStart: 7000,
          subEnd: 7100,
          payload: { color: "blue" },
          isControl: true,
        },
        {
          key: "treatment",
          subStart: 7100,
          subEnd: 7200,
          payload: { color: "red" },
          isControl: false,
        },
      ],
    },
    {
      id: "exp-unallocated-control",
      name: "Control fallback",
      status: "running",
      rangeStart: 9000,
      rangeEnd: 9400,
      unallocated: "control",
      configVersion: 11,
      variants: [
        {
          key: "control",
          subStart: 9000,
          subEnd: 9200,
          payload: { color: "blue" },
          isControl: true,
        },
      ],
    },
    {
      id: "exp-paused",
      name: "Paused",
      status: "paused",
      rangeStart: 2000,
      rangeEnd: 3000,
      unallocated: "control",
      configVersion: 1,
      variants: [
        {
          key: "control",
          subStart: 2000,
          subEnd: 3000,
          payload: { color: "blue" },
          isControl: true,
        },
      ],
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubConfigFetch(
  body: unknown = config,
  status = 200,
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse(body, status),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function makeClient(timeoutMs?: number) {
  return initTrafficLab({
    baseUrl: BASE_URL,
    token: TOKEN,
    layerId: LAYER_ID,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

function makeClientWithPrefix(apiPrefix: string) {
  return initTrafficLab({
    baseUrl: BASE_URL,
    token: TOKEN,
    layerId: LAYER_ID,
    apiPrefix,
  });
}

/**
 * Find an input whose real bucket falls in `[start, end)`. Uses the
 * separately vector-pinned hash as ground truth for resolution tests.
 */
async function findUnitInRange(
  start: number,
  end: number,
): Promise<{ unitId: string; bucket: number }> {
  for (let index = 0; index < 100_000; index++) {
    const unitId = `unit-${index}`;
    const bucket = await bucketFor(unitId, LAYER_ID, SALT);
    if (bucket >= start && bucket < end) {
      return { unitId, bucket };
    }
  }
  throw new Error(`no test unit found in bucket range [${start}, ${end})`);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("refreshConfig", () => {
  it("POSTs the layer id and Bearer token to assignment.config", async () => {
    const fetchMock = stubConfigFetch();
    const client = initTrafficLab({
      baseUrl: `${BASE_URL}/`,
      token: TOKEN,
      layerId: LAYER_ID,
    });

    await client.refreshConfig();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${BASE_URL}/v1/actions/assignment.config`);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Bearer ${TOKEN}`,
    );
    expect(new Headers(init?.headers).get("content-type")).toBe(
      "application/json",
    );
    expect(JSON.parse(init?.body as string)).toEqual({ layer_id: LAYER_ID });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws config_not_loaded when read before a successful refresh", async () => {
    stubConfigFetch();
    const client = makeClient();

    await expect(client.getAssignment("user-42")).rejects.toThrow(
      "config_not_loaded",
    );
    await expect(client.getAssignments(["user-42"])).rejects.toThrow(
      "config_not_loaded",
    );
  });

  it("fails on a non-2xx response and keeps the config unloaded", async () => {
    stubConfigFetch({ error: "unauthorized" }, 401);
    const client = makeClient();

    await expect(client.refreshConfig()).rejects.toThrow(/401/);
    await expect(client.getAssignment("user-42")).rejects.toThrow(
      "config_not_loaded",
    );
  });

  it("rejects a malformed config without loading it", async () => {
    stubConfigFetch({ salt: 42, experiments: [] });
    const client = makeClient();

    await expect(client.refreshConfig()).rejects.toThrow("invalid_config");
    await expect(client.getAssignment("user-42")).rejects.toThrow(
      "config_not_loaded",
    );
  });

  it("keeps the previous config when a later refresh fails", async () => {
    stubConfigFetch();
    const client = makeClient();
    await client.refreshConfig();
    await expect(client.getAssignment("user-42")).resolves.toMatchObject({
      bucket: 5014,
      variantKey: "control",
    });

    vi.unstubAllGlobals();
    stubConfigFetch({ error: "server_error" }, 500);
    await expect(client.refreshConfig()).rejects.toThrow(/500/);

    await expect(client.getAssignment("user-42")).resolves.toMatchObject({
      bucket: 5014,
      variantKey: "control",
    });
  });

  it("aborts a refresh that exceeds timeoutMs", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(25);
    const refresh = client.refreshConfig();
    const rejection = expect(refresh).rejects.toThrow(/abort/i);
    await vi.advanceTimersByTimeAsync(25);
    await rejection;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(true);
  });
});

describe("apiPrefix", () => {
  it.each([
    [undefined, "/v1"],
    ["", "/v1"],
    ["/", "/v1"],
    ["v1", "/v1"],
    ["/api", "/api"],
    ["api", "/api"],
    ["api/", "/api"],
    ["/api/", "/api"],
    ["  /api/  ", "/api"],
  ])("normalizes %p to %p", (raw, expected) => {
    expect(normalizeApiPrefix(raw)).toBe(expected);
  });

  it("uses the default /v1 prefix for assignment config", async () => {
    const fetchMock = stubConfigFetch();
    await makeClient().refreshConfig();

    expect(fetchMock.mock.calls[0]![0]).toBe(
      `${BASE_URL}/v1/actions/assignment.config`,
    );
  });

  it("honors an explicit /api prefix", async () => {
    const fetchMock = stubConfigFetch();
    await makeClientWithPrefix("/api").refreshConfig();

    expect(fetchMock.mock.calls[0]![0]).toBe(
      `${BASE_URL}/api/actions/assignment.config`,
    );
  });

  it("normalizes an explicit prefix without leading or trailing slashes", async () => {
    const fetchMock = stubConfigFetch();
    await makeClientWithPrefix("api/").refreshConfig();

    expect(fetchMock.mock.calls[0]![0]).toBe(
      `${BASE_URL}/api/actions/assignment.config`,
    );
  });

  it("treats an empty prefix as the default /v1", async () => {
    const fetchMock = stubConfigFetch();
    await makeClientWithPrefix("").refreshConfig();

    expect(fetchMock.mock.calls[0]![0]).toBe(
      `${BASE_URL}/v1/actions/assignment.config`,
    );
  });
});

describe("getAssignment", () => {
  it("resolves a vector-pinned unit locally (bucket 5014 -> control)", async () => {
    stubConfigFetch();
    const client = makeClient();
    await client.refreshConfig();

    await expect(client.getAssignment("user-42")).resolves.toEqual({
      bucket: 5014,
      experimentId: "exp-variants",
      experimentName: "Variant split",
      configVersion: 7,
      variantKey: "control",
      payload: { color: "blue" },
      isControl: true,
    });
  });

  it("resolves a bucket in a treatment sub-range", async () => {
    stubConfigFetch();
    const client = makeClient();
    await client.refreshConfig();
    const unit = await findUnitInRange(5500, 6000);

    await expect(client.getAssignment(unit.unitId)).resolves.toEqual({
      bucket: unit.bucket,
      experimentId: "exp-variants",
      experimentName: "Variant split",
      configVersion: 7,
      variantKey: "treatment",
      payload: { color: "red" },
      isControl: false,
    });
  });

  it("groups an uncovered bucket into control when unallocated is control", async () => {
    stubConfigFetch();
    const client = makeClient();
    await client.refreshConfig();
    const unit = await findUnitInRange(9200, 9400);

    await expect(client.getAssignment(unit.unitId)).resolves.toEqual({
      bucket: unit.bucket,
      experimentId: "exp-unallocated-control",
      experimentName: "Control fallback",
      configVersion: 11,
      variantKey: "control",
      payload: { color: "blue" },
      isControl: true,
    });
  });

  it("returns null for an uncovered bucket when unallocated is none", async () => {
    stubConfigFetch();
    const client = makeClient();
    await client.refreshConfig();
    const unit = await findUnitInRange(7200, 8000);

    await expect(client.getAssignment(unit.unitId)).resolves.toBeNull();
  });

  it("returns null when the bucket misses every experiment range", async () => {
    stubConfigFetch();
    const client = makeClient();
    await client.refreshConfig();

    // "user:42" is vector-pinned to bucket 9436, outside every range below.
    await expect(client.getAssignment("user:42")).resolves.toBeNull();
  });

  it("ignores experiments that are not running", async () => {
    stubConfigFetch();
    const client = makeClient();
    await client.refreshConfig();
    const unit = await findUnitInRange(2000, 3000);

    await expect(client.getAssignment(unit.unitId)).resolves.toBeNull();
  });

  it("preserves input order and null entries in a batch", async () => {
    stubConfigFetch();
    const client = makeClient();
    await client.refreshConfig();
    const treatment = await findUnitInRange(5500, 6000);

    const assignments = await client.getAssignments([
      "user-42",
      "user:42",
      treatment.unitId,
    ]);

    expect(assignments).toHaveLength(3);
    expect(assignments[0]).toMatchObject({
      bucket: 5014,
      variantKey: "control",
    });
    expect(assignments[1]).toBeNull();
    expect(assignments[2]).toMatchObject({
      bucket: treatment.bucket,
      variantKey: "treatment",
    });
  });

  it("uses a fresh config after a second refresh", async () => {
    const first = stubConfigFetch();
    const client = makeClient();
    await client.refreshConfig();
    expect(first).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
    stubConfigFetch({ salt: SALT, experiments: [] });
    await client.refreshConfig();

    await expect(client.getAssignment("user-42")).resolves.toBeNull();
  });
});
