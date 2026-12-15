import { configDefaults, defineConfig } from "vitest/config";

// The sweeps (`test/sweeps`) run apart, with `SWEEPS=1` (`pnpm test:sweeps`): the generated
// matrices and the heap measured in child processes. The normal run keeps a fixed sample of each.
const sweeps = process.env.SWEEPS === "1";

export default defineConfig({
  test: {
    include: sweeps ? ["test/sweeps/**/*.test.ts"] : ["test/**/*.test.ts"],
    exclude: sweeps ? configDefaults.exclude : [...configDefaults.exclude, "test/sweeps/**"],
    // A sweep is thousands of relayed streams, or a child process measuring the heap.
    testTimeout: 60_000,
  },
});
