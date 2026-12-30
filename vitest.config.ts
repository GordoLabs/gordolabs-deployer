import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    // Every test file is a process of its own. VITEST_MAX_WORKERS raises the cap.
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS) || 4,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
