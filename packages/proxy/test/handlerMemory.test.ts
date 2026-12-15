import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("keeps only the counted encoding while a body waits for admission", () => {
  const out = execFileSync(
    process.execPath,
    [
      "--expose-gc",
      "--experimental-transform-types",
      "--no-warnings",
      fileURLToPath(new URL("./heap/handlerWaiting.ts", import.meta.url)),
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  const measured = JSON.parse(out.trim()) as {
    sleeps: number;
    counted: number;
    retained: number;
    length: number;
  };
  expect(measured.sleeps).toBe(1);
  expect(measured.counted).toBe(measured.length);
  // A full second 7 MiB copy is not measurement noise; allow 1 MiB for runtime buffers.
  expect(measured.retained).toBeLessThanOrEqual(measured.counted + 1024 * 1024);
});
