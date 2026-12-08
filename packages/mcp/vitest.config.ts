import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // The MCP server is a plain Node.js stdio process; no Workers runtime.
    environment: "node",
  },
});
