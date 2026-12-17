import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["test/**/*.test.ts"] } },
      // The loop's own tests, each job of theirs run through the adapter over a fake runner.
      {
        test: {
          name: "loop",
          dir: "../queue/test",
          include: ["**/*.test.ts"],
          // The sweeps run apart, as the queue's own (`SWEEPS=1`).
          exclude: ["sweeps/**", "**/node_modules/**"],
          testTimeout: 60_000,
          setupFiles: [new URL("./test/loop/setup.ts", import.meta.url).pathname],
        },
      },
    ],
  },
});
