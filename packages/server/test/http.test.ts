import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerConfig } from "../src/config";
import { startServer } from "../src/runtime/bootstrap";

interface RunningServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

let workDir: string;
let staticDir: string;
let server: RunningServer | undefined;

const INDEX_HTML = "<!doctype html><title>TrafficLab</title><div id=app></div>";

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "trafficlab-server-http-"));
  staticDir = path.join(workDir, "web");
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, "index.html"), INDEX_HTML);
});

afterEach(async () => {
  if (server !== undefined) {
    await server.close();
    server = undefined;
  }
  fs.rmSync(workDir, { recursive: true, force: true });
});

async function start(
  overrides: Partial<ServerConfig> = {},
): Promise<RunningServer> {
  server = await startServer({
    port: 0,
    databasePath: path.join(workDir, "data", "trafficlab.db"),
    staticDir,
    ...overrides,
  });
  return server;
}

function setCookie(response: Response): string {
  const value = response.headers.get("set-cookie");
  expect(value).toBeTruthy();
  return value!;
}

/** Extract the session cookie from a `set-cookie` header, dropping attributes. */
function sessionCookie(response: Response): string {
  const setCookie = response.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
}

async function registerAndLogin(url: string): Promise<string> {
  const credentials = {
    email: "ada@example.com",
    password: "correct horse battery",
    name: "Ada",
  };

  const register = await fetch(`${url}/v1/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(credentials),
  });
  expect(register.status).toBe(200);

  const login = await fetch(`${url}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: credentials.email,
      password: credentials.password,
    }),
  });
  expect(login.status).toBe(200);
  return sessionCookie(login);
}

describe("server HTTP app", () => {
  it("serves health on both API prefixes", async () => {
    const running = await start();

    for (const prefix of ["/v1", "/api"]) {
      const response = await fetch(`${running.url}${prefix}/health`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
  });

  it("serves the web index at /", async () => {
    const running = await start();

    const response = await fetch(`${running.url}/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("TrafficLab");
  });

  it("returns a JSON 404 for unknown API paths instead of the SPA", async () => {
    const running = await start();

    for (const pathname of ["/v1/unknown", "/api/unknown"]) {
      const response = await fetch(`${running.url}${pathname}`);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });

  it("registers, logs in, then creates a layer and assigns units", async () => {
    const running = await start();
    const cookie = await registerAndLogin(running.url);

    const create = await fetch(`${running.url}/v1/actions/layer.create`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "checkout", description: "checkout flow" }),
    });
    expect(create.status).toBe(200);
    const layer = (await create.json()) as { id: string; name: string };
    expect(layer.name).toBe("checkout");
    expect(layer.id).toEqual(expect.any(String));

    const assign = await fetch(`${running.url}/api/actions/assignment.assign`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ layer_id: layer.id, unit_ids: ["user-1", "user-2"] }),
    });
    expect(assign.status).toBe(200);
    const body = (await assign.json()) as {
      assignments: { unit_id: string; bucket: number }[];
    };
    expect(body.assignments).toHaveLength(2);
    expect(body.assignments.map((item) => item.unit_id)).toEqual([
      "user-1",
      "user-2",
    ]);
    for (const assignment of body.assignments) {
      expect(assignment.bucket).toEqual(expect.any(Number));
    }
  });

  it("omits Secure from session cookies when secureCookies is false", async () => {
    const running = await start({ secureCookies: false });
    const credentials = {
      email: "ada@example.com",
      password: "correct horse battery",
      name: "Ada",
    };

    const register = await fetch(`${running.url}/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(credentials),
    });
    expect(register.status).toBe(200);
    expect(setCookie(register)).not.toMatch(/;\s*Secure\b/i);

    const login = await fetch(`${running.url}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: credentials.email,
        password: credentials.password,
      }),
    });
    expect(login.status).toBe(200);
    expect(setCookie(login)).not.toMatch(/;\s*Secure\b/i);
  });

  it("includes Secure in session cookies when secureCookies is true", async () => {
    const running = await start({ secureCookies: true });
    const credentials = {
      email: "ada@example.com",
      password: "correct horse battery",
      name: "Ada",
    };

    const register = await fetch(`${running.url}/v1/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(credentials),
    });
    expect(register.status).toBe(200);
    expect(setCookie(register)).toMatch(/;\s*Secure\b/i);

    const login = await fetch(`${running.url}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: credentials.email,
        password: credentials.password,
      }),
    });
    expect(login.status).toBe(200);
    expect(setCookie(login)).toMatch(/;\s*Secure\b/i);
  });

  it("releases the port when closed", async () => {
    const running = await start();
    await fetch(`${running.url}/v1/health`);

    await running.close();
    server = undefined;

    // Both observable signals: new connections fail, and the port can be bound
    // again by another process.
    await expect(fetch(`${running.url}/v1/health`)).rejects.toThrow();

    await new Promise<void>((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(running.port, "127.0.0.1", () => {
        probe.close(() => resolve());
      });
    });
  });
});
