import { defineConfig } from "vitest/config";

// The suite spawns ~35k git processes per run, so spawning dominates. Capping workers below the
// core count is faster in aggregate (657s vs 1528s of test time) and leaves room for parallel
// checkouts on the same machine. The longer timeout keeps that contention off the 5s default.
export default defineConfig({
  test: {
    maxWorkers: 3,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    globalSetup: ["tests/helpers/build.ts"],
    setupFiles: ["tests/helpers/isolate-home.ts"],
  },
});
