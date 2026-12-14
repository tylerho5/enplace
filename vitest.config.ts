import { configDefaults, defineConfig } from "vitest/config";

// The suite spawns ~22k git processes per run, so spawning dominates. Capping workers below the
// core count is faster in aggregate (657s vs 1528s of test time). Overlapping runs on one machine
// share the same cap through tests/helpers/slots.ts. The longer timeout keeps that contention off the 5s default.
export default defineConfig({
  test: {
    // verify/ holds the opt-in checks (vitest.verify.config.ts)
    exclude: [...configDefaults.exclude, "verify/**"],
    maxWorkers: 3,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    globalSetup: ["tests/helpers/build.ts", "tests/helpers/temp-root.ts"],
    setupFiles: ["tests/helpers/isolate-home.ts"],
  },
});
