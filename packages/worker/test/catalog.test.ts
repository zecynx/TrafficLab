/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { listActions } from "../src/actions";
import type { Env } from "../src/env";
import { SESSION_COOKIE } from "../src/middleware/auth";

const password = "correct-horse-battery-staple";

function sessionCookieOf(res: Response): string {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const values = headers.getSetCookie?.() ?? [];
  const cookie = values.find((value) =>
    value.startsWith(`${SESSION_COOKIE}=`),
  );
  if (cookie === undefined) {
    throw new Error("response has no session cookie");
  }
  return cookie.split(";")[0];
}

let cookie = "";

async function register(): Promise<string> {
  const res = await SELF.fetch("https://example.com/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "A",
      email: "catalog@example.com",
      password,
    }),
  });
  expect(res.status).toBe(200);
  return sessionCookieOf(res);
}

interface CatalogEntry {
  name: string;
  description: string;
  inputSchema: {
    type?: unknown;
    properties?: Record<string, { type?: unknown }>;
    required?: unknown;
  };
  sessionOnly: boolean;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, (env as unknown as Env).TEST_MIGRATIONS!);
  cookie = await register();
});

describe("GET /api/actions-catalog", () => {
  it("requires authentication", async () => {
    const res = await SELF.fetch("https://example.com/api/actions-catalog");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("returns every registered action in registration order", async () => {
    const res = await SELF.fetch("https://example.com/api/actions-catalog", {
      headers: { cookie },
    });

    expect(res.status).toBe(200);
    const catalog = (await res.json()) as CatalogEntry[];

    const registered = listActions();
    expect(catalog.map((entry) => entry.name)).toEqual(
      registered.map((action) => action.name),
    );
    for (const entry of catalog) {
      expect(typeof entry.description).toBe("string");
      expect(entry.description.length).toBeGreaterThan(0);
      expect(typeof entry.sessionOnly).toBe("boolean");
      expect(entry.inputSchema).toMatchObject({ type: "object" });
    }
  });

  it("marks token.* actions sessionOnly and leaves regular actions open to tokens", async () => {
    const res = await SELF.fetch("https://example.com/api/actions-catalog", {
      headers: { cookie },
    });
    const catalog = (await res.json()) as CatalogEntry[];
    const byName = new Map(catalog.map((entry) => [entry.name, entry]));

    for (const name of ["token.create", "token.list", "token.revoke"]) {
      expect(byName.get(name)?.sessionOnly).toBe(true);
    }
    expect(byName.get("assignment.assign")?.sessionOnly).toBe(false);
    expect(byName.get("layer.create")?.sessionOnly).toBe(false);
  });

  it("publishes zod input schemas as JSON Schema with required fields", async () => {
    const res = await SELF.fetch("https://example.com/api/actions-catalog", {
      headers: { cookie },
    });
    const catalog = (await res.json()) as CatalogEntry[];

    const createToken = catalog.find((entry) => entry.name === "token.create");
    expect(createToken).toBeDefined();
    expect(createToken?.inputSchema.type).toBe("object");
    expect(createToken?.inputSchema.required).toContain("name");
    expect(createToken?.inputSchema.properties?.name?.type).toBe("string");
  });
});
