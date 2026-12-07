import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useAuthStore, type MeResponse } from "./auth";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const ALICE: MeResponse = {
  user: { id: "user-a", email: "alice@example.com", name: "Alice" },
  tenant: { id: "tenant-a", name: "Alpha" },
  role: "experimenter",
};

const BOB: MeResponse = {
  user: { id: "user-b", email: "bob@example.com", name: "Bob" },
  tenant: { id: "tenant-b", name: "Beta" },
  role: "viewer",
};

const DEMO_ADMIN: MeResponse = {
  user: {
    id: "demo-admin",
    email: "demo-admin@trafficlab.dev",
    name: "Demo Admin",
  },
  tenant: { id: "tenant-demo", name: "Demo" },
  role: "tenant_admin",
};

beforeEach(() => {
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("auth store", () => {
  it("flags only the fixed demo accounts", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(200, DEMO_ADMIN))
      .mockResolvedValueOnce(jsonResponse(200, ALICE));
    vi.stubGlobal("fetch", fetchMock);

    const auth = useAuthStore();
    expect(auth.isDemoAccount).toBe(false);

    await auth.refreshUser();
    expect(auth.isDemoAccount).toBe(true);

    await auth.refreshUser();
    expect(auth.isDemoAccount).toBe(false);
  });

  it("refreshUser ignores stale responses via seq", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.stubGlobal("fetch", fetchMock);

    const auth = useAuthStore();

    // Two overlapping refreshes: the later request is issued second.
    const firstCall = auth.refreshUser();
    const secondCall = auth.refreshUser();

    // The newer request resolves first and owns the state.
    second.resolve(jsonResponse(200, BOB));
    await secondCall;
    expect(auth.user).toMatchObject({ id: "user-b" });
    expect(auth.tenant).toMatchObject({ id: "tenant-b" });
    expect(auth.role).toBe("viewer");

    // The older request resolves afterwards and must not overwrite it.
    first.resolve(jsonResponse(200, ALICE));
    await firstCall;
    expect(auth.user).toMatchObject({ id: "user-b" });
    expect(auth.tenant).toMatchObject({ id: "tenant-b" });
    expect(auth.role).toBe("viewer");
  });

  it("logout increments seq and clears user", async () => {
    const pendingMe = deferred<Response>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(200, ALICE)) // initial /me
      .mockReturnValueOnce(pendingMe.promise) // in-flight /me during logout
      .mockResolvedValueOnce(new Response(null, { status: 204 })); // logout
    vi.stubGlobal("fetch", fetchMock);

    const auth = useAuthStore();
    await auth.refreshUser();
    expect(auth.isAuthenticated).toBe(true);

    const inFlight = auth.refreshUser();
    await auth.logout();

    expect(auth.user).toBeNull();
    expect(auth.tenant).toBeNull();
    expect(auth.role).toBeNull();
    expect(auth.isAuthenticated).toBe(false);

    // A response that lands after logout must not resurrect the session.
    pendingMe.resolve(jsonResponse(200, ALICE));
    await inFlight;

    expect(auth.user).toBeNull();
    expect(auth.isAuthenticated).toBe(false);
  });
});
