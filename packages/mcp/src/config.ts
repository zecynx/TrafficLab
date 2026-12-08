export interface McpConfig {
  baseUrl: string;
  token: string;
  timeoutMs: number;
  /**
   * API path prefix, always normalized to one leading slash and no trailing
   * slash. Defaults to `/v1`; use `/api` for servers older than 0.2.0.
   */
  apiPrefix: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_API_PREFIX = "/v1";

/**
 * Normalizes an API path prefix to one leading slash and no trailing slash.
 *
 * Lenient by design so configuration copied from a URL or a previous client
 * version keeps working: `"api"`, `"/api/"`, and `" api/ "` all become
 * `"/api"`. Missing, empty, or bare `/` prefixes fall back to `/v1`.
 */
export function normalizeApiPrefix(raw?: string): string {
  const trimmed = (raw ?? DEFAULT_API_PREFIX).trim();
  if (trimmed === "" || trimmed === "/") return DEFAULT_API_PREFIX;
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, "");
}

/** Matches the worker's generated tokens: `tl_` + 32 bytes as lowercase hex. */
const TOKEN_PATTERN = /^tl_[0-9a-f]{64}$/;

function configExample(): string {
  return JSON.stringify(
    {
      mcpServers: {
        trafficlab: {
          command: "npx",
          args: ["-y", "@trafficlab/mcp"],
          env: {
            TRAFFICLAB_BASE_URL: "https://trafficlab.example.com",
            TRAFFICLAB_API_TOKEN: "<your-token>",
          },
        },
      },
    },
    null,
    2,
  );
}

function codexConfigExample(): string {
  return [
    "[mcp_servers.trafficlab]",
    'command = "npx"',
    'args = ["-y", "@trafficlab/mcp"]',
    'env = { TRAFFICLAB_BASE_URL = "https://trafficlab.example.com", TRAFFICLAB_API_TOKEN = "<your-token>" }',
  ].join("\n");
}

function configurationHelp(problems: string[]): string {
  const example = configExample();
  return [
    "TrafficLab MCP configuration error:",
    ...problems.map((problem) => `- ${problem}`),
    "",
    "Set both TRAFFICLAB_BASE_URL and TRAFFICLAB_API_TOKEN in the MCP client environment.",
    "",
    "Claude Code (~/.claude.json):",
    example,
    "",
    "Cursor (~/.cursor/mcp.json):",
    example,
    "",
    "Codex (~/.codex/config.toml):",
    codexConfigExample(),
  ].join("\n");
}

/** Returns true for absolute `http:`/`https:` URLs the Worker client can call. */
function isValidBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Reads and validates the MCP server configuration from environment variables.
 * Throws an Error containing copy-paste configuration examples for each agent
 * client when required values are missing or invalid.
 *
 * `TRAFFICLAB_API_PREFIX` is optional and lenient: it defaults to `/v1` and is
 * normalized to one leading slash and no trailing slash.
 */
export function loadConfig(env: NodeJS.ProcessEnv): McpConfig {
  const rawBaseUrl = env.TRAFFICLAB_BASE_URL?.trim();
  const baseUrl = rawBaseUrl?.replace(/\/+$/, "");
  const token = env.TRAFFICLAB_API_TOKEN?.trim();
  const rawTimeout = env.TRAFFICLAB_TIMEOUT_MS;
  const apiPrefix = normalizeApiPrefix(env.TRAFFICLAB_API_PREFIX);

  const problems: string[] = [];
  if (!baseUrl) {
    problems.push(
      "TRAFFICLAB_BASE_URL is required (for example https://trafficlab.example.com)",
    );
  } else if (!isValidBaseUrl(baseUrl)) {
    problems.push(
      "TRAFFICLAB_BASE_URL must be a valid absolute http(s) URL (for example https://trafficlab.example.com)",
    );
  }
  if (!token) {
    problems.push("TRAFFICLAB_API_TOKEN is required");
  } else if (!TOKEN_PATTERN.test(token)) {
    // Never echo the value: it is a secret and may contain injected content.
    problems.push(
      "TRAFFICLAB_API_TOKEN does not match the expected format (tl_ followed by 64 hex characters); create a new token in Settings → API tokens",
    );
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (rawTimeout !== undefined) {
    const parsed = Number(rawTimeout.trim());
    if (
      rawTimeout.trim() === "" ||
      !/^\d+$/.test(rawTimeout.trim()) ||
      !Number.isSafeInteger(parsed) ||
      parsed <= 0
    ) {
      problems.push(
        `TRAFFICLAB_TIMEOUT_MS must be a positive integer (got "${rawTimeout}")`,
      );
    } else {
      timeoutMs = parsed;
    }
  }

  if (problems.length > 0) {
    throw new Error(configurationHelp(problems));
  }

  return { baseUrl: baseUrl!, token: token!, timeoutMs, apiPrefix };
}
