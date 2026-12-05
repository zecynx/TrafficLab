import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The MCP server is a plain Node.js stdio process; no Workers runtime.
    environment: "node",
  },
});
