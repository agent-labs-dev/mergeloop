import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // A job that waits hours for its checks is a thousand steps, each on SQLite.
    testTimeout: 60_000,
  },
});
