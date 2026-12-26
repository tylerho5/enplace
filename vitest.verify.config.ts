import { defineConfig } from "vitest/config";
import { ENVS } from "./verify/delivery/space.js";

// The opt-in delivery check (npm run verify:delivery). vitest.config.ts keeps verify/ out of `npm test`.
// One project per environment, so each runs in its own process: every sync spawns git dozens of times.
export default defineConfig({
  test: {
    maxWorkers: ENVS.length,
    globalSetup: ["verify/delivery/summary.ts"],
    projects: ENVS.map((_, i) => ({
      test: {
        name: `delivery ${i + 1}/${ENVS.length}`,
        include: ["verify/delivery/delivery.test.ts"],
        setupFiles: ["tests/helpers/isolate-home.ts"],
        env: {
          DELIVERY_ENV: String(i),
          // Let all delivery forks run together unless the caller set a machine-wide limit.
          ENPLACE_TEST_SLOTS: process.env.ENPLACE_TEST_SLOTS || String(ENVS.length),
        },
        testTimeout: 0,
      },
    })),
  },
});
