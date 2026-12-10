import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("a body that arrives in one-byte chunks is held within the memory budget", () => {
  const child = fileURLToPath(new URL("./memory/review-fragmented-body-child.ts", import.meta.url));
  const output = execFileSync(
    process.execPath,
    ["--expose-gc", "--experimental-transform-types", "--no-warnings", child],
    { encoding: "utf8", timeout: 60_000 },
  );
  const sample = JSON.parse(output.trim()) as {
    retained: number;
    bytes: number;
    elapsedMs: number;
  };
  // Coalescing the fragments or refusing them early with 503 are both safe outcomes.
  expect(sample.bytes).toBeGreaterThan(0);
  expect(sample.bytes).toBeLessThanOrEqual(1_000_000);
  // The body is below 1 MiB: what is held for it stays far under the isolate's 128 MiB.
  expect(sample.retained, JSON.stringify(sample)).toBeLessThan(128 * 1024 * 1024);
}, 60_000);
