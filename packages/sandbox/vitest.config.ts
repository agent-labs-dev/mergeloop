import { defineConfig } from "vitest/config";

// The sweeps (`test/sweeps`): the generated suites at their full size, run apart with `SWEEPS=1`
// (`pnpm test:sweeps`), which CI runs as a job of its own. `pnpm test` runs a fixed sample of each.
const sweeps = process.env.SWEEPS === "1";

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: sweeps ? ["test/sweeps/**/*.test.ts"] : ["test/**/*.test.ts"],
          exclude: sweeps ? [] : ["test/runtime/**", "test/platform/**", "test/sweeps/**"],
          testTimeout: sweeps ? 600_000 : 30_000,
        },
      },
      // Boots local workerd: slow, so `pnpm test` leaves it out.
      {
        extends: true,
        test: {
          name: "runtime",
          include: ["test/runtime/**/*.test.ts"],
          globalSetup: ["test/runtime/setup.ts"],
          // Each file deploys the one stack: one at a time.
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 300_000,
        },
      },
      // The local platform on Docker (`test/platform`): its own command, `pnpm test:platform`.
      {
        extends: true,
        test: {
          name: "platform",
          include: ["test/platform/**/*.platform.test.ts"],
          globalSetup: ["test/runtime/setup.ts"],
          fileParallelism: false,
          testTimeout: 300_000,
          hookTimeout: 900_000,
        },
      },
    ],
  },
});
