import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CatalogAction } from "../src/catalog.js";
import { fetchCatalog } from "../src/catalog.js";
import { loadConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";

const validToken = `tl_${"a".repeat(64)}`;

const config = {
  baseUrl: "https://trafficlab.example.com",
  token: validToken,
  timeoutMs: 10_000,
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
};

afterEach(() => {
  vi.unstubAllGlobals();
});

async function connect(catalog: CatalogAction[]): Promise<{
  sdk: Client;
  close: () => Promise<void>;
}> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = buildServer(catalog, config);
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
        "https://trafficlab.example.com/api/actions/assignment.assign",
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
      "https://trafficlab.example.com/api/actions-catalog",
    );
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({
      authorization: `Bearer ${validToken}`,
    });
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
    });
  });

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
