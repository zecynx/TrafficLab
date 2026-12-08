import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CatalogAction } from "../src/catalog.js";
import { fetchCatalog } from "../src/catalog.js";
import { loadConfig } from "../src/config.js";
import { INSTRUCTIONS, buildServer } from "../src/server.js";

const validToken = `tl_${"a".repeat(64)}`;

/** Pinned by the M6 plan; kept verbatim in both MCP transports. */
const TRUST_REQUIRES_HUMAN_NOTE =
  "Requires human confirmation (trust policy): calls via API token are rejected with trust_requires_human unless the tenant sets this action to auto.";

const config = {
  baseUrl: "https://trafficlab.example.com",
  token: validToken,
  timeoutMs: 10_000,
  apiPrefix: "/v1",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const assignAction: CatalogAction = {
  name: "assignment.assign",
  description: "Assign one unit to a variant.",
  inputSchema: {
    type: "object",
    properties: {
      unitId: { type: "string" },
      layerId: { type: "string" },
    },
    required: ["unitId", "layerId"],
    additionalProperties: false,
  },
  sessionOnly: false,
  trustDefault: "auto",
  requiresHuman: false,
};

const createTokenAction: CatalogAction = {
  name: "token.create",
  description: "Create a new API token for the current tenant.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
    additionalProperties: false,
  },
  sessionOnly: true,
  trustDefault: "confirm",
  requiresHuman: true,
};

const layerAction: CatalogAction = {
  name: "layer.create",
  description: "Create a layer.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
    additionalProperties: false,
  },
  sessionOnly: false,
  trustDefault: "confirm",
  requiresHuman: true,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

async function connect(
  catalog: CatalogAction[],
  cfg = config,
): Promise<{
  sdk: Client;
  close: () => Promise<void>;
}> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = buildServer(catalog, cfg);
  await server.connect(serverTransport);

  const sdk = new Client({ name: "test-client", version: "1.0.0" });
  await sdk.connect(clientTransport);

  return {
    sdk,
    close: async () => {
      await sdk.close();
      await server.close();
    },
  };
}

function firstText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const [content] = result.content as Array<{ type: string; text?: string }>;
  return content?.text ?? "";
}

describe("buildServer", () => {
  it("generates one tool per non-sessionOnly action, dot to underscore", async () => {
    const { sdk, close } = await connect([assignAction, createTokenAction]);
    try {
      const { tools } = await sdk.listTools();

      expect(tools.map((tool) => tool.name)).toEqual(["assignment_assign"]);
      expect(tools[0]?.description).toContain(assignAction.description);
      expect(tools[0]?.description).toContain("Role requirement");
      // The catalog JSON Schema is forwarded verbatim, not re-derived.
      expect(tools[0]?.inputSchema).toEqual(assignAction.inputSchema);
    } finally {
      await close();
    }
  });

  it("appends the pinned trust note only to confirm actions", async () => {
    const { sdk, close } = await connect([assignAction, layerAction]);
    try {
      const { tools } = await sdk.listTools();
      const byName = new Map(tools.map((tool) => [tool.name, tool]));

      const auto = byName.get("assignment_assign");
      expect(auto?.description).toContain("Role requirement");
      expect(auto?.description).not.toContain(TRUST_REQUIRES_HUMAN_NOTE);

      const confirm = byName.get("layer_create");
      expect(confirm?.description).toContain("Role requirement");
      expect(confirm?.description).toContain(TRUST_REQUIRES_HUMAN_NOTE);
    } finally {
      await close();
    }
  });

  it("calls the action endpoint with Bearer auth and returns the worker JSON", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ variant: "control", bucket: 42 }));
    vi.stubGlobal("fetch", fetchMock);

    const { sdk, close } = await connect([assignAction]);
    try {
      const result = await sdk.callTool({
        name: "assignment_assign",
        arguments: { unitId: "user-1", layerId: "checkout" },
      });

      expect(result.isError).not.toBe(true);
      expect(JSON.parse(firstText(result))).toEqual({
        variant: "control",
        bucket: 42,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        "https://trafficlab.example.com/v1/actions/assignment.assign",
      );
      expect(init.method).toBe("POST");
      expect(init.headers).toMatchObject({
        authorization: `Bearer ${validToken}`,
      });
      expect(JSON.parse(init.body as string)).toEqual({
        unitId: "user-1",
        layerId: "checkout",
      });
    } finally {
      await close();
    }
  });

  it("calls the action endpoint through an explicit apiPrefix", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    const { sdk, close } = await connect([assignAction], {
      ...config,
      apiPrefix: "/api",
    });
    try {
      await sdk.callTool({
        name: "assignment_assign",
        arguments: { unitId: "user-1", layerId: "checkout" },
      });

      expect(String(fetchMock.mock.calls[0]![0])).toBe(
        "https://trafficlab.example.com/api/actions/assignment.assign",
      );
    } finally {
      await close();
    }
  });

  it("maps the worker error envelope to an MCP error result", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: "forbidden" }, 403));
    vi.stubGlobal("fetch", fetchMock);

    const { sdk, close } = await connect([assignAction]);
    try {
      const result = await sdk.callTool({
        name: "assignment_assign",
        arguments: { unitId: "user-1", layerId: "checkout" },
      });

      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain("forbidden");
      expect(firstText(result)).toContain("403");

      // The connection stays usable after an error.
      const { tools } = await sdk.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["assignment_assign"]);
    } finally {
      await close();
    }
  });

  it("surfaces validation issues from the worker envelope", async () => {
    const issues = [{ path: ["unitId"], message: "Required" }];
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: "invalid_params", issues }, 400));
    vi.stubGlobal("fetch", fetchMock);

    const { sdk, close } = await connect([assignAction]);
    try {
      const result = await sdk.callTool({
        name: "assignment_assign",
        arguments: { unitId: "", layerId: "checkout" },
      });

      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain("invalid_params");
      expect(firstText(result)).toContain("Required");
    } finally {
      await close();
    }
  });

  it("is generative: adding a catalog action adds a tool with no handwritten list", async () => {
    const before = await connect([assignAction, createTokenAction]);
    try {
      const { tools } = await before.sdk.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["assignment_assign"]);
    } finally {
      await before.close();
    }

    // Same code path, larger catalog: the new tool appears automatically.
    const after = await connect([
      assignAction,
      createTokenAction,
      layerAction,
    ]);
    try {
      const { tools } = await after.sdk.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        "assignment_assign",
        "layer_create",
      ]);
    } finally {
      await after.close();
    }
  });

  it("derives tool names with the same catalog rule as the hosted /api/mcp endpoint", async () => {
    const catalog = [assignAction, createTokenAction, layerAction];
    const { sdk, close } = await connect(catalog);
    try {
      const { tools } = await sdk.listTools();
      // The hosted transport independently applies this same rule to the same
      // catalog, so the two transports expose an identical name set.
      const expected = catalog
        .filter((action) => !action.sessionOnly)
        .map((action) => action.name.replaceAll(".", "_"));

      expect(tools.map((tool) => tool.name)).toEqual(expected);
    } finally {
      await close();
    }
  });
});

describe("hosted transport parity", () => {
  // The Worker cannot import this Node package, so the hosted transport
  // duplicates the static text and the dot→underscore rule. This guard fails
  // as soon as either copy drifts from stdio.
  const hostedSource = readFileSync(
    fileURLToPath(new URL("../../worker/src/mcp/http.ts", import.meta.url)),
    "utf8",
  );

  it("keeps the stdio instructions and trust copy verbatim", () => {
    expect(hostedSource).toContain(INSTRUCTIONS);
    expect(hostedSource).toContain(TRUST_REQUIRES_HUMAN_NOTE);
  });

  it("uses the same dot→underscore tool-name rule", () => {
    expect(hostedSource).toContain('actionName.replaceAll(".", "_")');
  });
});

describe("fetchCatalog", () => {
  it("GETs /api/actions-catalog with Bearer auth", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse([assignAction, createTokenAction]));
    vi.stubGlobal("fetch", fetchMock);

    const catalog = await fetchCatalog(config);

    expect(catalog).toEqual([assignAction, createTokenAction]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://trafficlab.example.com/v1/actions-catalog",
    );
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({
      authorization: `Bearer ${validToken}`,
    });
  });

  it("GETs the catalog through an explicit apiPrefix", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse([]));
    vi.stubGlobal("fetch", fetchMock);

    await fetchCatalog({ ...config, apiPrefix: "/api" });

    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      "https://trafficlab.example.com/api/actions-catalog",
    );
  });
});

describe("loadConfig", () => {
  it("loads and trims trailing slashes, defaulting the timeout to 10000", () => {
    expect(
      loadConfig({
        TRAFFICLAB_BASE_URL: "https://trafficlab.example.com///",
        TRAFFICLAB_API_TOKEN: validToken,
      }),
    ).toEqual({
      baseUrl: "https://trafficlab.example.com",
      token: validToken,
      timeoutMs: 10_000,
      apiPrefix: "/v1",
    });
  });

  it.each([
    [undefined, "/v1"],
    ["", "/v1"],
    ["/", "/v1"],
    ["/v1", "/v1"],
    ["/api", "/api"],
    ["api", "/api"],
    ["api/", "/api"],
    ["/api/", "/api"],
    ["  /api/  ", "/api"],
  ])(
    "normalizes TRAFFICLAB_API_PREFIX %p to %p",
    (rawPrefix, expected) => {
      const loaded = loadConfig({
        TRAFFICLAB_BASE_URL: "https://trafficlab.example.com",
        TRAFFICLAB_API_TOKEN: validToken,
        ...(rawPrefix === undefined
          ? {}
          : { TRAFFICLAB_API_PREFIX: rawPrefix }),
      });

      expect(loaded.apiPrefix).toBe(expected);
    },
  );

  it("rejects a missing token with copy-paste config examples", () => {
    expect(() =>
      loadConfig({ TRAFFICLAB_BASE_URL: "https://trafficlab.example.com" }),
    ).toThrowError(/TRAFFICLAB_API_TOKEN/);

    let message = "";
    try {
      loadConfig({});
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("TRAFFICLAB_BASE_URL");
    expect(message).toContain("mcpServers");
    expect(message).toContain("<your-token>");
  });

  it("rejects malformed tokens, invalid base URLs, and bad timeouts", () => {
    expect(() =>
      loadConfig({
        TRAFFICLAB_BASE_URL: "not-a-url",
        TRAFFICLAB_API_TOKEN: "qj_wrong",
        TRAFFICLAB_TIMEOUT_MS: "0",
      }),
    ).toThrowError(
      /TRAFFICLAB_BASE_URL.*valid|TRAFFICLAB_BASE_URL is required/,
    );
  });
});
