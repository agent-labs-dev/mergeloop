import { configDefaults, defineConfig } from "vitest/config";

// The sweeps (`test/sweeps`) run apart, with `SWEEPS=1` (`pnpm test:sweeps`): the generated
// matrices and the heap measured in child processes. The normal run keeps a fixed sample of each.
const sweeps = process.env.SWEEPS === "1";

export default defineConfig({
  test: {
    include: sweeps ? ["test/sweeps/**/*.test.ts"] : ["test/**/*.test.ts"],
    exclude: sweeps ? configDefaults.exclude : [...configDefaults.exclude, "test/sweeps/**"],
    // The sweeps run one file at a time: their child processes measure the heap, and none is to
    // wait on another for the machine. A test's own timeout is the only clock any of them has
    // (`test/child.ts`), and it is generous: ten minutes for a sweep's test, a minute otherwise.
    fileParallelism: !sweeps,
    testTimeout: sweeps ? 600_000 : 60_000,
  },
});
