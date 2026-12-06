/**
 * Minimal QueryJudge HTTP client (spike A contract).
 *
 * Every request carries the link token as a Bearer credential. Errors are
 * classified as `network_error`, `http_error`, or `invalid_json`; their
 * messages never include the token (or the response body, which callers may
 * want to surface separately) so credentials cannot leak through logs.
 */
export const QJ_TIMEOUT_MS = 10_000;

export type QjErrorCode = "network_error" | "http_error" | "invalid_json";

export class QjClientError extends Error {
  constructor(
    public readonly code: QjErrorCode,
    message: string,
    /** HTTP status for `http_error`/`invalid_json` responses. */
    public readonly status?: number,
  ) {
    super(message);
    this.name = "QjClientError";
  }
}

/**
 * Inner round object carried by the round envelope (spike A). Prefer
 * `QjRound` when typing a client response; use this only when extracting the
 * nested `round` value.
 */
export interface QjRoundBody {
  id: string;
  status: string;
  name?: string;
  judging?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Round creation/read envelope: `{ round: { id, status, ... } }` (spike A),
 * matching the envelope-level shape of `QjProgress` and `QjMetrics`.
 */
export interface QjRound {
  round: QjRoundBody;
  [key: string]: unknown;
}

/** `GET /api/rounds/:id/progress` shape (spike A). */
export interface QjProgress {
  status: string;
  total: number;
  pending: number;
  llm: {
    total: number;
    pending: number;
    success: number;
    failed: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** `GET /api/rounds/:id/metrics` shape (spike A). */
export interface QjMetrics {
  overall: {
    ndcg: Record<string, number>;
    precision?: Record<string, number>;
    mrr?: Record<string, number>;
    [key: string]: unknown;
  };
  by_category?: unknown;
  [key: string]: unknown;
}

export interface QjClient {
  get<T = unknown>(path: string): Promise<T>;
  post<T = unknown>(path: string, body: unknown): Promise<T>;
}

function requestUrl(endpoint: string, path: string): string {
  const base = endpoint.replace(/\/+$/, "");
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

export function qjClient(endpoint: string, token: string): QjClient {
  async function request<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), QJ_TIMEOUT_MS);

    try {
      let response: Response;
      try {
        response = await fetch(requestUrl(endpoint, path), {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
      } catch {
        // The thrown error can embed the request URL or headers; never echo it.
        throw new QjClientError(
          "network_error",
          "QueryJudge could not be reached",
        );
      }

      if (!response.ok) {
        throw new QjClientError(
          "http_error",
          `QueryJudge returned HTTP ${response.status}`,
          response.status,
        );
      }

      try {
        return (await response.json()) as T;
      } catch {
        throw new QjClientError(
          "invalid_json",
          "QueryJudge returned an invalid JSON response",
          response.status,
        );
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    get: <T = unknown>(path: string) => request<T>("GET", path),
    post: <T = unknown>(path: string, body: unknown) =>
      request<T>("POST", path, body),
  };
}
