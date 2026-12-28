import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Webview components import each other through "@/", as in the extension's Vite build.
  resolve: { alias: { "@": resolve(import.meta.dirname, "extensions/codemcp/src") } },
  test: {
    include: ["packages/*/test/**/*.test.ts", "extensions/*/test/**/*.test.ts", "integration-tests/test/**/*.test.ts"],
    environment: "node",
    setupFiles: ["./extensions/codemcp/test/support/rm-retry.ts"],
    // Hosted runners are slow and share their disks: process-spawning tests get room there (files that need more call vi.setConfig).
    ...(process.env["CI"] ? { testTimeout: 60_000, hookTimeout: 60_000, maxWorkers: Math.min(4, availableParallelism()) } : {}),
  },
});
