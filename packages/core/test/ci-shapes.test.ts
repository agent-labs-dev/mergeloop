// What the CI reader builds from a workflow is bounded by a constant times the workflow's bytes, in
// time and in memory, for every construct it reads, and what it returns is at most `MAX` commands,
// none longer than the workflow: each shape of `fixtures/ciShapes.ts`, grown fourfold to 1 MiB in a
// Node whose heap is far smaller than any quadratic growth, and held to the Rust's own reading of
// the same shapes and of mixed workflows (`fixtures/ci.rust.jsonl`).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { MAX, verifyFromCi } from "../src/ci.ts";
import { SHAPES } from "./fixtures/ciShapes.ts";

const fixtures = new URL("./fixtures/", import.meta.url).pathname;
const jsonl = (file: string) =>
  readFileSync(fixtures + file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

describe("the CI reader", () => {
  it("reads every workflow as the Rust does", () => {
    const rust = new Map(
      jsonl("ci.rust.jsonl").map((r: { id: string; commands: Array<string> }) => [
        r.id,
        r.commands,
      ]),
    );
    const differ: Array<string> = [];
    for (const { id, yaml } of jsonl("ci.inputs.jsonl") as Array<{ id: string; yaml: string }>) {
      const ours = verifyFromCi([["a.yml", yaml]]);
      if (JSON.stringify(ours) !== JSON.stringify(rust.get(id)))
        differ.push(`${id}: Rust ${JSON.stringify(rust.get(id))}, this ${JSON.stringify(ours)}`);
    }
    expect(differ).toEqual([]);
    expect(rust.size).toBeGreaterThan(400);
  });

  it("takes time linear in each construct, and gives at most MAX commands no longer than it", () => {
    const ci = new URL("../src/ci.ts", import.meta.url).pathname;
    const shapes = new URL("./fixtures/ciShapes.ts", import.meta.url).pathname;
    const out = execFileSync(
      process.execPath,
      [
        "--max-old-space-size=64",
        "--input-type=module",
        "-e",
        `import { verifyFromCi } from ${JSON.stringify(ci)};
         import { SHAPES } from ${JSON.stringify(shapes)};
         const sized = (shape, bytes) => {
           let n = 1;
           while (shape(n).length < bytes) n *= 2;
           return shape(n);
         };
         const results = {};
         for (const [name, shape] of Object.entries(SHAPES)) {
           results[name] = [256 * 1024, 1024 * 1024].map((bytes) => {
             const yaml = sized(shape, bytes);
             const t0 = performance.now();
             const commands = verifyFromCi([["a.yml", yaml]]);
             const ms = performance.now() - t0;
             return { bytes: yaml.length, ms, count: commands.length, longest: Math.max(0, ...commands.map((c) => c.length)) };
           });
         }
         console.log(JSON.stringify(results));`,
      ],
      { encoding: "utf8" },
    );
    const results = JSON.parse(out) as Record<
      string,
      Array<{ bytes: number; ms: number; count: number; longest: number }>
    >;
    expect(Object.keys(results)).toEqual(Object.keys(SHAPES));
    for (const [name, [small, large]] of Object.entries(results)) {
      if (small === undefined || large === undefined) throw new Error(name);
      // At 1 MiB, well within what any load makes of it, where a quadratic read takes minutes or
      // aborts its heap; and no time is held to another's, which load can skew.
      expect(large.ms, name).toBeLessThan(5_000);
      for (const r of [small, large]) {
        expect(r.count, name).toBeLessThanOrEqual(MAX);
        expect(r.longest, name).toBeLessThanOrEqual(r.bytes);
      }
    }
  }, 120_000);
});
