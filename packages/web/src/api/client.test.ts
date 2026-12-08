import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, apiUrl } from "./client";

function mockFetch(status: number, body?: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => {
    if (body === undefined) {
      return new Response(null, { status });
    }
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api client", () => {
  it("non-2xx throws ApiError with envelope code", async () => {
    mockFetch(401, { error: "unauthorized" });

    await expect(api("/api/auth/me")).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });
  });

  it("attaches validation issues to the ApiError", async () => {
    const issues = [{ path: ["email"], message: "Invalid email" }];
    mockFetch(400, { error: "invalid_params", issues });

    await expect(api("/api/actions/member.invite", { method: "POST" })).rejects.toMatchObject({
      status: 400,
      code: "invalid_params",
      issues,
    });
  });

  it("falls back to an http_<status> code when the envelope is missing", async () => {
    mockFetch(502, { message: "bad gateway" });

    const error = await api("/api/auth/me").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 502, code: "http_502" });
  });

  it("204 resolves to undefined", async () => {
    mockFetch(204);

    await expect(api("/api/auth/logout", { method: "POST" })).resolves.toBeUndefined();
  });

  it("parses JSON success responses", async () => {
    mockFetch(200, { ok: true });

    await expect(api("/api/auth/login", { method: "POST" })).resolves.toEqual({ ok: true });
  });

  it("rewrites frozen /api paths to /v1", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    await api("/api/health");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/v1/health");
    fetchMock.mockRestore();
  });

  it("leaves an explicit /v1 path unchanged", () => {
    expect(apiUrl("/v1/health")).toBe("/v1/health");
  });
});
