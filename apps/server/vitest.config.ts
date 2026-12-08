import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["test/**/*.test.ts"], exclude: ["test/integ.test.ts"] },
      },
      // Boots workerd and emulators: slow, so `pnpm test` leaves it out.
      {
        extends: true,
        test: {
          name: "dev",
          include: ["test/integ.test.ts"],
          globalSetup: ["test/dev-setup.ts"],
          testTimeout: 120_000,
          hookTimeout: 300_000,
        },
      },
    ],
  },
});
