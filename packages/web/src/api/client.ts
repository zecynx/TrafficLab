/**
 * Thin JSON fetch wrapper for the worker API.
 *
 * Every worker error uses the `{ error: "<snake_code>", issues? }` envelope,
 * so callers can branch on `ApiError.code` instead of parsing messages.
 */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    /** Validation issues for `invalid_params` responses. */
    public issues?: unknown,
  ) {
    super(code);
    this.name = "ApiError";
  }
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function envelopeOf(body: unknown): { error?: string; issues?: unknown } {
  if (typeof body !== "object" || body === null) return {};
  const record = body as { error?: unknown; issues?: unknown };
  return {
    error: typeof record.error === "string" ? record.error : undefined,
    issues: record.issues,
  };
}

/**
 * Versioned API prefix. `/api` stays as a frozen alias on the worker, but the
 * web client sends everything to the formal `/v1` surface.
 */
export const API_PREFIX = "/v1";

/**
 * Normalize a legacy `/api...` path to the versioned prefix. Anything that is
 * not the frozen alias (already `/v1/...`, absolute URLs, relative paths) is
 * returned untouched.
 */
export function apiUrl(path: string): string {
  if (path === "/api") return API_PREFIX;
  return path.startsWith("/api/") ? `${API_PREFIX}${path.slice(4)}` : path;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  if (typeof init?.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(apiUrl(path), {
    credentials: "same-origin",
    ...init,
    headers,
  });

  if (!response.ok) {
    const envelope = envelopeOf(await readJson(response));
    throw new ApiError(
      response.status,
      envelope.error ?? `http_${response.status}`,
      envelope.issues,
    );
  }

  if (response.status === 204 || response.status === 205) {
    return undefined as T;
  }

  return (await readJson(response)) as T;
}
