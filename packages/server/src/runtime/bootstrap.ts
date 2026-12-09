import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import type { CoreConfig } from "@trafficlab/core/config";
import type { EventIngestMessage, Services } from "@trafficlab/core/ports";
import { handleEventIngestBatch } from "@trafficlab/core/queues/event-ingest";
import { createPasswordHasher } from "../adapters/passwords";
import { createInProcessQueue } from "../adapters/queue";
import { startScheduler, type SchedulerHandle } from "../adapters/scheduler";
import { createSessionStore, ensureSessionSchema } from "../adapters/sessions";
import { loadConfig, type ServerConfig } from "../config";
import { migrateDatabase, openDatabase } from "../db/sqlite";
import { createHttpApp } from "../http/app";

export interface RunningServer {
  /** Actual bound port (resolved when `port: 0` was requested). */
  port: number;
  url: string;
  close(): Promise<void>;
}

/** Project the server config onto the domain layer's neutral configuration. */
function coreConfig(config: ServerConfig): CoreConfig {
  return {
    credentialKey: config.credentialKey,
    demoMode: config.demoMode,
    demoResetToken: config.demoResetToken,
    secureCookies: config.secureCookies,
  };
}

/** Host to advertise; wildcard binds are reachable through loopback locally. */
function displayHost(host: string): string {
  return host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
}

/**
 * Boot the Node deployment: open and migrate SQLite, wire the core ports, start
 * the in-process event queue and cron loop, then listen over HTTP.
 *
 * The queue is created before `services` because `services.eventsQueue` points
 * at it; its `getServices` closure resolves the bundle lazily on first consume.
 */
export async function startServer(
  overrides: Partial<ServerConfig> = {},
): Promise<RunningServer> {
  const config: ServerConfig = { ...loadConfig(), ...overrides };

  const { raw, db } = openDatabase(config.databasePath);
  migrateDatabase(db, config.migrationsDir);
  ensureSessionSchema(raw);

  const passwords = createPasswordHasher();
  const domainConfig = coreConfig(config);
  let services: Services | undefined;

  const queue = createInProcessQueue<EventIngestMessage>({
    getServices: () => {
      if (services === undefined) {
        throw new Error("startServer: queue consumed before services were built");
      }
      return services;
    },
    consumer: async (message, { db: database, config: runtimeConfig }) => {
      let retry = false;
      await handleEventIngestBatch(database, runtimeConfig, {
        messages: [
          {
            id: randomUUID(),
            body: message.body,
            retry() {
              retry = true;
            },
          },
        ],
      });
      if (retry) message.retry();
      else message.ack();
    },
  });

  services = {
    db,
    sessions: createSessionStore(raw),
    eventsQueue: queue,
    passwords,
    config: domainConfig,
  };

  const scheduler: SchedulerHandle = startScheduler({
    db,
    config: domainConfig,
    passwords,
  });

  const app = createHttpApp({ services, staticDir: config.staticDir });

  let httpServer: ServerType;
  try {
    httpServer = await new Promise<ServerType>((resolve, reject) => {
      const server = serve(
        { fetch: app.fetch, port: config.port, hostname: config.host },
        () => resolve(server),
      );
      server.once("error", reject);
    });
  } catch (error) {
    scheduler.stop();
    raw.close();
    throw error;
  }

  const port = (httpServer.address() as AddressInfo).port;
  let closing: Promise<void> | undefined;

  return {
    port,
    url: `http://${displayHost(config.host)}:${port}`,
    close() {
      closing ??= (async () => {
        scheduler.stop();
        await queue.idle();
        await new Promise<void>((resolve, reject) => {
          httpServer.close((error) => (error ? reject(error) : resolve()));
        });
        raw.close();
      })();
      return closing;
    },
  };
}
