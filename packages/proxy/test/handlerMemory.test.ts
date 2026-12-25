import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { nodeOk } from "./child.ts";

it("keeps only the counted encoding while a body waits for admission", async ({ signal }) => {
  const out = await nodeOk(
    [
      "--expose-gc",
      "--experimental-transform-types",
      "--no-warnings",
      fileURLToPath(new URL("./heap/handlerWaiting.ts", import.meta.url)),
    ],
    { signal },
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
