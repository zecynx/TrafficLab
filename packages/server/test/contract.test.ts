import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  startTestServer,
  type JsonRequestOptions,
  type JsonResponse,
  type TestServer,
} from "./support/server";

let server: TestServer;

beforeEach(async () => {
  server = await startTestServer();
});

afterEach(async () => {
  await server.close();
});

/**
 * Send the same request under both API mounts and require an identical status,
 * body, and JSON content type. The caller still asserts the exact expected
 * payload: parity alone must not degrade into "both are non-error".
 */
async function both(
  path: string,
  options: JsonRequestOptions = {},
): Promise<{ v1: JsonResponse<unknown>; api: JsonResponse<unknown> }> {
  const v1 = await server.json(`/v1${path}`, options);
  const api = await server.json(`/api${path}`, options);

  expect(v1.status, `/v1${path} status`).toBe(api.status);
  expect(v1.body, `/v1${path} body`).toEqual(api.body);
  expect(v1.headers.get("content-type"), `/v1${path} content-type`).toContain(
    "application/json",
  );
  expect(api.headers.get("content-type"), `/api${path} content-type`).toContain(
    "application/json",
  );

  return { v1, api };
}

async function registerAndLogin(): Promise<void> {
  await server.register();
  await server.login();
}

describe("v1 / api route contract", () => {
  it("serves the same health payload", async () => {
    const { v1 } = await both("/health");
    expect(v1.status).toBe(200);
    expect(v1.body).toEqual({ ok: true });
  });

  it("serves the same setup status before and after the first admin", async () => {
    const before = await both("/setup/status");
    expect(before.v1.status).toBe(200);
    expect(before.v1.body).toEqual({ needsSetup: true });

    await registerAndLogin();

    const after = await both("/setup/status");
    expect(after.v1.status).toBe(200);
    expect(after.v1.body).toEqual({ needsSetup: false });
  });

  it("rejects an unauthenticated action with the same 401 envelope", async () => {
    const { v1 } = await both("/actions/layer.list", {
      body: {},
      cookie: null,
    });
    expect(v1.status).toBe(401);
    expect(v1.body).toEqual({ error: "unauthorized" });
  });

  it("rejects an unknown action with the same 404 envelope", async () => {
    await registerAndLogin();

    const { v1 } = await both("/actions/not.a.real.action", { body: {} });
    expect(v1.status).toBe(404);
    expect(v1.body).toEqual({ error: "unknown_action" });
  });

  it("rejects invalid params with the same 400 envelope and issues", async () => {
    await registerAndLogin();

    // layer.create requires a non-empty name; `{}` is a deterministic invalid
    // body whose zod issues must match byte-for-byte across mounts.
    const { v1 } = await both("/actions/layer.create", { body: {} });
    expect(v1.status).toBe(400);
    expect(v1.body).toMatchObject({ error: "invalid_params" });
    expect(Array.isArray((v1.body as { issues?: unknown }).issues)).toBe(true);
  });

  it("returns the same JSON not_found for an unknown API path", async () => {
    const { v1 } = await both("/does-not-exist");
    expect(v1.status).toBe(404);
    expect(v1.body).toEqual({ error: "not_found" });
  });

  it("returns the same successful authenticated payload", async () => {
    await registerAndLogin();

    const layer = await server.action<{ id: string; name: string }>(
      "layer.create",
      { name: "checkout", description: "checkout flow" },
    );

    const listed = await both("/actions/layer.list", { body: {} });
    expect(listed.v1.status).toBe(200);
    expect(listed.v1.body).toEqual([
      expect.objectContaining({
        id: layer.id,
        name: "checkout",
        description: "checkout flow",
      }),
    ]);
  });
});
