import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("a body of alternating small and kept chunks is held within the memory budget", () => {
  const child = fileURLToPath(new URL("./memory/review-mixed-body-child.ts", import.meta.url));
  const output = execFileSync(
    process.execPath,
    ["--expose-gc", "--experimental-transform-types", "--no-warnings", child],
    { encoding: "utf8", timeout: 60_000 },
  );
  const sample = JSON.parse(output.trim()) as { retained: number; bytes: number; length: number };
  expect(sample.bytes).toBe(1024 * (4095 + 4096));
  expect(sample.length).toBe(sample.bytes);
  expect(sample.retained, JSON.stringify(sample)).toBeLessThan(128 * 1024 * 1024);
}, 60_000);
