import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "extensions/*/test/**/*.test.ts", "integration-tests/test/**/*.test.ts"],
    environment: "node",
    // Hosted runners are slow and share their disks: process-spawning tests get room there (files that need more call vi.setConfig).
    ...(process.env["CI"] ? { testTimeout: 60_000, hookTimeout: 60_000, maxWorkers: 2 } : {}),
  },
});
