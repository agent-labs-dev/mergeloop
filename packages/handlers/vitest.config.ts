import { configDefaults, defineConfig } from "vitest/config";

// The sweeps (`test/sweeps`) run apart, with `SWEEPS=1` (`pnpm test:sweeps`): CI runs them as a job
// of their own beside the rest, so neither waits on the other.
const sweeps = process.env.SWEEPS === "1";

export default defineConfig({
  test: {
    include: sweeps ? ["test/sweeps/**/*.test.ts"] : ["test/**/*.test.ts"],
    exclude: sweeps ? configDefaults.exclude : [...configDefaults.exclude, "test/sweeps/**"],
    // A walk sends every route as every caller, each on a fresh, seeded world: seconds each.
    testTimeout: 120_000,
    // A sweep file runs for minutes and reports once it ends: each test is named as it finishes, so
    // a run that is stopped at its time limit shows which test it was in.
    ...(sweeps ? { reporters: ["verbose"] } : {}),
  },
});
