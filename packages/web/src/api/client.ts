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

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  if (typeof init?.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, {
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
