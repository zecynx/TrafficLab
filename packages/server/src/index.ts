import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, type RunningServer } from "./runtime/bootstrap";

/**
 * Start the server and translate termination signals into an orderly shutdown:
 * stop cron, drain the event queue, close HTTP, then close SQLite.
 *
 * Startup is guarded so importing this module (for example from a test or a
 * bundler) does not bind a port as a side effect.
 */
export async function main(): Promise<RunningServer> {
  const server = await startServer();
  console.log(`TrafficLab server listening on ${server.url}`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`TrafficLab server received ${signal}, shutting down`);
    void server
      .close()
      .then(() => process.exit(0))
      .catch((error) => {
        console.error("TrafficLab server shutdown failed", error);
        process.exit(1);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  return server;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isEntryPoint()) {
  main().catch((error) => {
    console.error("TrafficLab server failed to start", error);
    process.exit(1);
  });
}
