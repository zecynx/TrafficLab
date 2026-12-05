/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:test";
import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { app, sanitizeError } from "../src/index";

const testEnv = env as unknown as Env;

const SECRET_PARAM = "super-secret-token-hash";
const QUERY = "SELECT * FROM api_tokens WHERE token_hash = ?";

function secretQueryError(): DrizzleQueryError {
  return new DrizzleQueryError(QUERY, [SECRET_PARAM], new Error("boom"));
}

describe("error handling", () => {
  it("sanitizeError strips bind params from a DrizzleQueryError", () => {
    const sanitized = sanitizeError(secretQueryError()) as {
      message?: string;
      query?: string;
      params?: unknown;
    };

    expect(sanitized.query).toBe(QUERY);
    expect(sanitized).not.toHaveProperty("params");
    expect(JSON.stringify(sanitized)).not.toContain(SECRET_PARAM);
  });

  it("onError returns 500 internal_server_error and never logs bind params", async () => {
    // Register a throw-away route whose handler surfaces a DrizzleQueryError
    // carrying bind params; the production onError must sanitize before logging.
    app.get("/__test_boom", () => {
      throw secretQueryError();
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await app.request("https://example.com/__test_boom", {}, testEnv);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal_server_error" });

      const logged = errorSpy.mock.calls
        .map((call) => call.map((arg) => JSON.stringify(arg)).join(" "))
        .join("\n");
      expect(logged).not.toContain(SECRET_PARAM);
      expect(logged).toContain(QUERY);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
