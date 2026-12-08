/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { listActions } from "../src/actions";
import type { Env } from "../src/env";
import { SESSION_COOKIE } from "../src/middleware/auth";

const password = "correct-horse-battery-staple";

interface CatalogEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  sessionOnly: boolean;
  trustDefault: "auto" | "confirm";
  requiresHuman: boolean;
}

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

async function register(): Promise<string> {
  const res = await SELF.fetch("https://example.com/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Coverage",
      email: "catalog-coverage@example.com",
      password,
    }),
  });
  expect(res.status).toBe(200);
  return sessionCookieOf(res);
}

let cookie = "";
let catalog: CatalogEntry[] = [];

beforeAll(async () => {
  await applyD1Migrations(env.DB, (env as unknown as Env).TEST_MIGRATIONS!);
  cookie = await register();
  const res = await SELF.fetch("https://example.com/api/actions-catalog", {
    headers: { cookie },
  });
  expect(res.status).toBe(200);
  catalog = (await res.json()) as CatalogEntry[];
});

/** Elements present in exactly one of the two sequences. */
function symmetricDifference(a: string[], b: string[]): string[] {
  const inA = new Set(a);
  const inB = new Set(b);
  return [
    ...a.filter((value) => !inB.has(value)),
    ...b.filter((value) => !inA.has(value)),
  ];
}

function isSessionOnly(action: ReturnType<typeof listActions>[number]): boolean {
  return (
    action.permission.kind === "role" &&
    action.permission.sessionOnly === true
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Structural JSON Schema checks for the generated MCP input schemas. The
 * Worker uses `z.toJSONSchema({ io: "input" })`, so every schema is a draft
 * 2020-12 object schema; `required`, when present, must name declared fields.
 */
function assertValidInputSchema(name: string, schema: Record<string, unknown>): void {
  expect(isPlainObject(schema), `${name} schema is an object`).toBe(true);
  expect(schema.$schema, `${name} $schema`).toBe(
    "https://json-schema.org/draft/2020-12/schema",
  );
  expect(schema.type, `${name} type`).toBe("object");

  const properties = schema.properties;
  expect(isPlainObject(properties), `${name} properties`).toBe(true);
  const declaredProperties = properties as Record<string, unknown>;

  for (const [property, propertySchema] of Object.entries(declaredProperties)) {
    expect(
      isPlainObject(propertySchema),
      `${name}.${property} has a schema object`,
    ).toBe(true);
  }

  if (schema.required !== undefined) {
    expect(Array.isArray(schema.required), `${name} required is an array`).toBe(
      true,
    );
    const required = schema.required as unknown[];
    for (const field of required) {
      expect(typeof field, `${name} required entry`).toBe("string");
      expect(
        Object.prototype.hasOwnProperty.call(
          declaredProperties,
          field as PropertyKey,
        ),
        `${name} required field ${String(field)} is declared in properties`,
      ).toBe(true);
    }
    expect(new Set(required).size, `${name} required has no duplicates`).toBe(
      required.length,
    );
  }
}

describe("action catalog coverage", () => {
  it("contains every registered action and nothing else", () => {
    const registered = listActions().map((action) => action.name);
    const published = catalog.map((entry) => entry.name);

    // Both directions: no action is dropped and no phantom action appears.
    expect(symmetricDifference(published, registered)).toEqual([]);
    expect(published).toEqual(registered);
  });

  it("drops exactly the sessionOnly actions from the MCP tool set", () => {
    const registered = listActions();
    const expectedTools = registered
      .filter((action) => !isSessionOnly(action))
      .map((action) => action.name);
    const publishedTools = catalog
      .filter((entry) => !entry.sessionOnly)
      .map((entry) => entry.name);

    expect(symmetricDifference(publishedTools, expectedTools)).toEqual([]);
    expect(publishedTools).toEqual(expectedTools);

    // Credential management (token.*) and self-service password change are
    // session-only, so they are the tools an MCP client must never see.
    const sessionOnly = catalog
      .filter((entry) => entry.sessionOnly)
      .map((entry) => entry.name);
    expect(sessionOnly).toEqual([
      "token.create",
      "token.list",
      "token.revoke",
      "account.changePassword",
    ]);
  });

  it("publishes a valid JSON Schema for every action", () => {
    for (const entry of catalog) {
      assertValidInputSchema(entry.name, entry.inputSchema);
    }
  });

  it("declares required inputs for actions that need them", () => {
    const byName = new Map(catalog.map((entry) => [entry.name, entry]));

    expect(byName.get("layer.create")?.inputSchema.required).toContain("name");
    expect(byName.get("assignment.assign")?.inputSchema.required).toEqual([
      "layer_id",
      "unit_ids",
    ]);
    expect(byName.get("trust.set")?.inputSchema.required).toEqual([
      "action",
      "mode",
    ]);

    // List/get-only actions take no required input, so `required` is legitimately
    // absent rather than an empty array.
    expect(byName.get("layer.list")?.inputSchema.required).toBeUndefined();
  });

  it("stamps the registry's trust defaults on every catalog entry", () => {
    const byName = new Map(catalog.map((entry) => [entry.name, entry]));

    for (const action of listActions()) {
      const entry = byName.get(action.name);
      expect(entry, `${action.name} is published`).toBeDefined();
      expect(entry?.trustDefault, `${action.name} trustDefault`).toBe(
        action.trustDefault,
      );
      // A freshly registered tenant has no overrides, so the effective mode
      // equals the built-in default.
      expect(entry?.requiresHuman, `${action.name} requiresHuman`).toBe(
        action.trustDefault === "confirm",
      );
    }

    expect(byName.get("layer.create")?.requiresHuman).toBe(true);
    expect(byName.get("assignment.assign")?.requiresHuman).toBe(false);
  });
});
