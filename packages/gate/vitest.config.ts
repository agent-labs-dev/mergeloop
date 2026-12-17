import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["test/**/*.test.ts"], exclude: ["test/runtime/**"] },
      },
      // Boots local workerd: `pnpm test` leaves it out, and CI runs it with the other runtimes.
      { extends: true, test: { name: "runtime", include: ["test/runtime/**/*.test.ts"] } },
    ],
  },
});
