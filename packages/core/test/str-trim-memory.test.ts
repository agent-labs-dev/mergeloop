// Trimming costs no memory beyond its input and the one slice it returns, whatever the input: run
// in a Node whose heap holds little more than the largest input here (32 MiB of UTF-16).
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "@effect/vitest";
import { isWhitespace, trim, trimEnd, trimStart } from "../src/str.ts";

const N = 16 * 1024 * 1024;
/** Each input as code, and what trim, trimStart and trimEnd take off its length. */
const INPUTS: Record<string, readonly [string, ReadonlyArray<number> | "all"]> = {
  "all whitespace": [`" ".repeat(${N})`, "all"],
  "no whitespace inside": [`" " + "x".repeat(${N - 2}) + "\\u0085"`, [2, 1, 1]],
  astral: [`"\\u{1F600}".repeat(${N / 4})`, [0, 0, 0]],
  "lone surrogates": [`" \\ud800" + "\\udc00\\ud800".repeat(${N / 4}) + "\\u3000"`, [2, 1, 1]],
};

describe("trimming", () => {
  for (const [name, [input, taken]] of Object.entries(INPUTS))
    it(`holds no copy of ${name} in a 48 MiB heap`, () => {
      const str = new URL("../src/str.ts", import.meta.url).pathname;
      const out = execFileSync(
        process.execPath,
        [
          "--max-old-space-size=48",
          "--input-type=module",
          "-e",
          `import * as Str from ${JSON.stringify(str)};
           const s = ${input};
           const lengths = [Str.trim(s), Str.trimStart(s), Str.trimEnd(s)].map((r) => r.length);
           console.log(JSON.stringify({ length: s.length, lengths }));`,
        ],
        { encoding: "utf8" },
      );
      const { length, lengths } = JSON.parse(out) as { length: number; lengths: Array<number> };
      expect(lengths).toEqual(taken === "all" ? [0, 0, 0] : taken.map((t) => length - t));
    }, 60_000);

  it("strips exactly Rust's White_Space at either end, one UTF-16 unit each, and nothing else", () => {
    for (let cp = 0; cp <= 0xffff; cp++) {
      const c = String.fromCharCode(cp);
      const ws = isWhitespace(c);
      expect(trim(`${c}a${c}`), `U+${cp.toString(16)}`).toBe(ws ? "a" : `${c}a${c}`);
      expect(trimStart(`${c}${c}a`)).toBe(ws ? "a" : `${c}${c}a`);
      expect(trimEnd(`a${c}${c}`)).toBe(ws ? "a" : `a${c}${c}`);
    }
    // An astral char, or half of one, is never whitespace: it stays, and stops the trim.
    expect(trim(" \u{1F600} ")).toBe("\u{1F600}");
    expect(trim("　\ud800 \udc00\u0085")).toBe("\ud800 \udc00");
  });
});
