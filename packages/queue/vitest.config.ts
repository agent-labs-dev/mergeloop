import { configDefaults, defineConfig } from "vitest/config";

// The sweeps (`test/sweeps`) run apart, with `SWEEPS=1` (`pnpm test:sweeps`): CI runs them as a job
// of their own beside the rest, so neither waits on the other.
const sweeps = process.env.SWEEPS === "1";

export default defineConfig({
  test: {
    include: sweeps ? ["test/sweeps/**/*.test.ts"] : ["test/**/*.test.ts"],
    exclude: sweeps ? configDefaults.exclude : [...configDefaults.exclude, "test/sweeps/**"],
    // A job that waits hours for its checks is a thousand steps, each on SQLite.
    testTimeout: 60_000,
  },
});
