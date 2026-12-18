import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      // What the Dockerfiles and entrypoints say, read as text: no Docker, so CI runs it with `ts`.
      {
        extends: true,
        test: { name: "pins", include: ["test/pins.test.ts", "test/bundle.test.ts"] },
      },
      // Builds each image and runs it: needs Docker, so it is run by hand (`pnpm test:images`).
      {
        extends: true,
        test: {
          name: "images",
          include: ["test/images/**/*.test.ts"],
          fileParallelism: false,
          testTimeout: 60 * 60_000,
          hookTimeout: 60 * 60_000,
        },
      },
    ],
  },
});
