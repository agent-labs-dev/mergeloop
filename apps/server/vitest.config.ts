import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: ["test/integ.test.ts", "test/whole.test.ts", "test/memory.test.ts"],
        },
      },
      // What a delivery holds, measured after forced collections: in a process of its own.
      {
        extends: true,
        test: {
          name: "memory",
          include: ["test/memory.test.ts"],
          pool: "forks",
          execArgv: ["--expose-gc"],
          testTimeout: 60_000,
        },
      },
      // Boots workerd and emulators: slow, so `pnpm test` leaves it out.
      {
        extends: true,
        test: {
          name: "dev",
          include: ["test/integ.test.ts", "test/whole.test.ts"],
          globalSetup: ["test/dev-setup.ts"],
          // Each file deploys the one stack into the run's one state directory, and destroys it
          // after: two at once read and tear down each other's state and database.
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 300_000,
        },
      },
    ],
  },
});
