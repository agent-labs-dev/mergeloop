import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // rewrite/ts-queue-04-fake-github brings the first test, and takes this out.
    passWithNoTests: true,
    include: ["test/**/*.test.ts"],
    // A job that waits hours for its checks is a thousand steps, each on SQLite.
    testTimeout: 60_000,
  },
});
