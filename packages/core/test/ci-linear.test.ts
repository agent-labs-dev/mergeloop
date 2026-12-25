// Reading a workflow costs time linear in its size, whatever its shape: a 1 MiB workflow, the most
// a job reads, is read in well under a second.
import { describe, expect, it } from "@effect/vitest";
import { verifyFromCi } from "../src/ci.ts";

const MIB = 1024 * 1024;
const head = "on: pull_request\njobs:\n  t:\n    steps:\n";

const SHAPES: Record<string, string> = {
  "a run block of one line of `#`s with no space before them": `${head}      - run: |\n          ${"a#".repeat(MIB / 2)}\n`,
  "working directories set outside any step": `on: pull_request\n${"defaults:\n  working-directory: d\n".repeat(MIB / 36)}${head}      - run: make\n`,
  "working directories at falling indents": `on: pull_request\n${Array.from({ length: MIB / 50 }, (_, i) => `${" ".repeat(20 - (i % 20))}defaults:\n${" ".repeat(22 - (i % 20))}working-directory: d\n`).join("")}${head}      - run: make\n`,
};

describe("reading a workflow", () => {
  for (const [shape, yaml] of Object.entries(SHAPES))
    it(`takes linear time on ${shape}`, () => {
      expect(yaml.length).toBeGreaterThan(MIB * 0.9);
      const t0 = performance.now();
      verifyFromCi([["a.yml", yaml]]);
      // Well within what any load makes of it; quadratic, it takes minutes.
      expect(performance.now() - t0).toBeLessThan(5_000);
    }, 120_000);
});

describe("defaults", () => {
  it("one line ends every default set further in than it, as the Rust's retain does", () => {
    // Two set further in than `b:`, both still in effect when it comes. What the Rust gives.
    const yaml = [
      "on: pull_request",
      "defaults:",
      "  run:",
      "    working-directory: top",
      "jobs:",
      "  a:",
      "    defaults:",
      "      run:",
      "        working-directory: inner",
      "    steps:",
      "      - run: make",
      "      defaults:",
      "        run:",
      "          working-directory: deeper",
      "  b:",
      "    steps:",
      "      - run: test",
      "",
    ].join("\n");
    expect(verifyFromCi([["a.yml", yaml]])).toEqual(["cd inner && make", "cd top && test"]);
  });
});
