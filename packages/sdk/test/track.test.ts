import { afterEach, describe, expect, it, vi } from "vitest";
import { initTrafficLab } from "../src/index.js";

const BASE_URL = "https://trafficlab.example.com";
const TOKEN = `tl_${"a".repeat(64)}`;
const LAYER_ID = "ui";
const SALT = "9f2c1a7b3d4e5f60";

const config = {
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
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface FetchHandlers {
  config?: () => Response | Promise<Response>;
  events?: () => Response | Promise<Response>;
}

function stubFetch(
  handlers: FetchHandlers = {},
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/actions/assignment.config")) {
        return handlers.config?.() ?? jsonResponse(config);
      }
      if (url.endsWith("/events")) {
        return (
          handlers.events?.() ??
          jsonResponse({ accepted: 1, invalid: 0, invalid_samples: [] })
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function makeClient(apiPrefix?: string) {
  return initTrafficLab({
    baseUrl: BASE_URL,
    token: TOKEN,
    layerId: LAYER_ID,
    ...(apiPrefix === undefined ? {} : { apiPrefix }),
  });
}

/** Extract the JSON body of the single `POST .../events` call. */
function trackedPayload(fetchMock: ReturnType<typeof vi.fn>): {
  events: Array<Record<string, unknown>>;
} {
  const call = fetchMock.mock.calls.find(([url]) =>
    String(url).endsWith("/events"),
  );
  if (call === undefined) throw new Error("no /events request was made");
  return JSON.parse((call[1] as RequestInit).body as string);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("track", () => {
  it("posts a batch and auto-fills variant_id/config_version snake_case", async () => {
    const fetchMock = stubFetch();
    const client = makeClient();
    await client.refreshConfig();

    const result = await client.track([
      {
        experimentId: "exp-variants",
        event: "purchase",
        unitId: "user-42",
        props: { value: 9.99 },
      },
    ]);

    expect(result).toEqual({ accepted: 1, invalid: 0, invalid_samples: [] });

    const call = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/events"),
    );
    expect(call).toBeDefined();
    expect(String(call![0])).toBe(`${BASE_URL}/v1/events`);
    const init = call![1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Bearer ${TOKEN}`,
    );
    expect(new Headers(init.headers).get("content-type")).toBe(
      "application/json",
    );

    const payload = trackedPayload(fetchMock);
    expect(payload.events).toHaveLength(1);
    const event = payload.events[0]!;
    expect(event).toMatchObject({
      unit_id: "user-42",
      experiment_id: "exp-variants",
      variant_id: "control",
      config_version: 7,
      event_name: "purchase",
      props: { value: 9.99 },
    });
    expect(Number.isSafeInteger(event.ts)).toBe(true);
    expect(event.ts as number).toBeGreaterThan(0);
    expect(event).not.toHaveProperty("event");
  });

  it("posts to the configured apiPrefix for both endpoints", async () => {
    const fetchMock = stubFetch();
    const client = makeClient("/api");
    await client.refreshConfig();

    await client.track([
      { experimentId: "exp-variants", event: "click", unitId: "user-42" },
    ]);

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      `${BASE_URL}/api/actions/assignment.config`,
      `${BASE_URL}/api/events`,
    ]);
  });

  it("omits attribution fields for a unit outside every experiment", async () => {
    const fetchMock = stubFetch();
    const client = makeClient();
    await client.refreshConfig();

    await client.track([
      { experimentId: "exp-variants", event: "click", unitId: "user:42" },
    ]);

    const [event] = trackedPayload(fetchMock).events;
    expect(event).toMatchObject({
      unit_id: "user:42",
      experiment_id: "exp-variants",
      event_name: "click",
    });
    expect(event).not.toHaveProperty("variant_id");
    expect(event).not.toHaveProperty("config_version");
  });

  // Type-level guarantee: `TrackEvent.unitId` is required, so there is no
  // "no unitId" runtime case to cover — `event.ingest` rejects such rows as
  // `missing_unit_id`.

  it("returns an all-zero result locally for an empty batch", async () => {
    const fetchMock = stubFetch();
    const client = makeClient();
    await client.refreshConfig();

    await expect(client.track([])).resolves.toEqual({
      accepted: 0,
      invalid: 0,
      invalid_samples: [],
    });

    // Config refresh only; no ingest POST for a batch that cannot be accepted.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an empty unitId locally without posting", async () => {
    const fetchMock = stubFetch();
    const client = makeClient();
    await client.refreshConfig();

    await expect(
      client.track([
        { experimentId: "exp-variants", event: "click", unitId: "" },
      ]),
    ).rejects.toThrow("invalid_unit_id");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not borrow an assignment from a different experiment", async () => {
    const fetchMock = stubFetch();
    const client = makeClient();
    await client.refreshConfig();

    // user-42 resolves into exp-variants; the event belongs to another one.
    await client.track([
      { experimentId: "exp-other", event: "click", unitId: "user-42" },
    ]);

    const [event] = trackedPayload(fetchMock).events;
    expect(event).not.toHaveProperty("variant_id");
    expect(event).not.toHaveProperty("config_version");
  });

  it("throws config_not_loaded before refreshing", async () => {
    const fetchMock = stubFetch();
    const client = makeClient();

    await expect(
      client.track([
        { experimentId: "exp-variants", event: "click", unitId: "user-42" },
      ]),
    ).rejects.toThrow("config_not_loaded");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws track_failed with the status on a non-2xx response", async () => {
    stubFetch({
      events: () => jsonResponse({ error: "server_error" }, 500),
    });
    const client = makeClient();
    await client.refreshConfig();

    await expect(
      client.track([
        { experimentId: "exp-variants", event: "click", unitId: "user-42" },
      ]),
    ).rejects.toThrow(/track_failed.*500/);
  });

  it("throws network_error when fetch rejects", async () => {
    stubFetch({
      events: () => {
        throw new TypeError("fetch failed");
      },
    });
    const client = makeClient();
    await client.refreshConfig();

    await expect(
      client.track([
        { experimentId: "exp-variants", event: "click", unitId: "user-42" },
      ]),
    ).rejects.toThrow("network_error");
  });
});

describe("startPolling", () => {
  it("refreshes on every interval until the stop function is called", async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetch();
    const client = makeClient();
    await client.refreshConfig();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const stop = client.startPolling(1_000);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("keeps the previous config when a poll fails and retries later", async () => {
    vi.useFakeTimers();
    let failing = false;
    const fetchMock = stubFetch({
      config: () =>
        failing
          ? jsonResponse({ error: "server_error" }, 500)
          : jsonResponse(config),
    });
    const client = makeClient();
    await client.refreshConfig();

    failing = true;
    const stop = client.startPolling(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(client.getAssignment("user-42")).resolves.toMatchObject({
      variantKey: "control",
      configVersion: 7,
    });

    failing = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await expect(client.getAssignment("user-42")).resolves.toMatchObject({
      variantKey: "control",
    });

    stop();
  });

  it("replaces the previous interval when started again", async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetch();
    const client = makeClient();
    await client.refreshConfig();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const stopFirst = client.startPolling(1_000);
    const stop = client.startPolling(1_000);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // The superseded stop function must not cancel the replacement interval.
    stopFirst();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not overlap a slow refresh with the next tick", async () => {
    vi.useFakeTimers();
    let defer = false;
    let release: (() => void) | null = null;
    const fetchMock = stubFetch({
      config: () => {
        if (!defer) return jsonResponse(config);
        return new Promise<Response>((resolve) => {
          release = () => resolve(jsonResponse(config));
        });
      },
    });
    const client = makeClient();
    await client.refreshConfig();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    defer = true;
    const stop = client.startPolling(1_000);

    // The first tick's refresh stays in flight past the next tick, which is
    // skipped instead of stacking a second request.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Once it settles, the following tick refreshes again.
    defer = false;
    release!();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    stop();
  });
});
