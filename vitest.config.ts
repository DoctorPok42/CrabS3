import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname) } },
  test: {
    environment: "node",
    setupFiles: ["tests/setup.ts"],
    // One shared PostgreSQL database: files must not run in parallel.
    fileParallelism: false,
  },
});
