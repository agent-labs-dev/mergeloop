import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // A walk sends every route as every caller, each on a fresh, seeded world: seconds each.
    testTimeout: 120_000,
  },
});
