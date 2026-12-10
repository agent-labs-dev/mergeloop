// Not in the Rust suite: `src` runs on Workers, so it uses no Node-only API.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";

const files = (dir: string): Array<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );

describe("workers", () => {
  it("srcUsesNoNodeOnlyApi", () => {
    const src = join(import.meta.dirname, "..", "src");
    for (const file of files(src)) {
      const text = readFileSync(file, "utf8");
      for (const banned of [
        /from "node:/,
        /\bBuffer\b/,
        /\bprocess\./,
        /\brequire\(/,
        /@effect\/platform-node/,
      ]) {
        expect(banned.test(text), `${file}: ${banned}`).toBe(false);
      }
    }
  });
});
