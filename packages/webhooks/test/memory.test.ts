// What `readPayload` holds for the largest deliveries: the review's six 25 MB shapes, each read in
// a process of its own whose V8 heap is capped at `HEAP_MB`.
//
// Why this cannot flake on a loaded machine: it asserts no time, and no heap delta measured
// mid-scan. It asserts that the scan completes at all under a heap limit, which V8 enforces by
// failing the process, whatever the load. Loading the code takes about 24 MB of that heap; what
// the scan holds is fixed by its layout (a few hundred slots, each string within its cap), tens
// of KB. A scan that held anything growing with the body would need its size again in heap:
// `JSON.parse` of these bodies costs 50 to 80 MB, the first scanner 300 to 500 MB. Each body is
// 25 MB of bytes outside the heap, as a Worker's request body is.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CAPS } from "../src/payload.ts";

const HEAP_MB = 40;
const CHILD = fileURLToPath(new URL("./memory/child.ts", import.meta.url));
const RETENTION = fileURLToPath(new URL("./memory/retention-child.ts", import.meta.url));

interface Line {
  readonly name: string;
  readonly bytes: number;
  readonly items: number;
  readonly json: boolean;
  readonly kept: number;
  readonly retained: number;
  readonly offHeap: number;
  readonly ref: number | string | null;
  readonly touches: ReadonlyArray<boolean | null> | null;
}

describe("the largest deliveries", () => {
  it("readsEachOfTheSixShapesUnderAFortyMegabyteHeap", () => {
    const out = execFileSync(
      process.execPath,
      [
        "--expose-gc",
        `--max-old-space-size=${HEAP_MB}`,
        "--experimental-transform-types",
        "--no-warnings",
        CHILD,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
    );
    const lines = out
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Line);
    expect(lines.map((l) => l.name)).toEqual([
      "push of few commits with many files",
      "push of a thousand commits",
      "push of ten thousand small commits",
      "check run with a big output",
      "a kept string of escapes",
      "push of tiny commits",
    ]);
    for (const l of lines) {
      expect(l.bytes, l.name).toBeGreaterThan(24 * 1024 * 1024);
      expect(l.json, l.name).toBe(true);
      // What it keeps: the payload's few fields, under a kilobyte here.
      expect(l.kept, l.name).toBeLessThan(1024);
      // What it holds once done, collected: nothing of the body (loose, as a heap is), in the
      // heap or out of it: a scanner that kept a copy of the body in a buffer shows here.
      expect(l.retained, l.name).toBeLessThan(1024 * 1024);
      expect(l.offHeap, l.name).toBeLessThan(1024 * 1024);
    }
    const by = new Map(lines.map((l) => [l.name, l]));
    // Folded, however many commits: the config file's last touch.
    expect(by.get("push of few commits with many files")?.touches).toEqual([true, null]);
    expect(by.get("push of a thousand commits")?.touches).toEqual([true, null]);
    expect(by.get("push of tiny commits")?.touches).toEqual([null, null]);
    expect(by.get("push of tiny commits")?.items).toBeGreaterThan(400_000);
    // A kept field past its cap is there, but read as no string.
    expect(by.get("a kept string of escapes")?.ref).toBe("Symbol(other)");
    expect(CAPS.ref).toBeLessThan(by.get("a kept string of escapes")?.bytes ?? 0);
  }, 60_000);

  // What outlives an answer holds nothing of the body: three 10 MB deliveries whose door never
  // answers and ignores its interruption, each answered 503 at the deadline; their bodies all
  // collected while the doors still hang. Counted with `WeakRef`s after forced collections in a
  // process of its own: a body still reachable is never collected, whatever the load.
  it("anAnswerOutlivedHoldsNothingOfTheBody", () => {
    const out = execFileSync(
      process.execPath,
      ["--expose-gc", "--experimental-transform-types", "--no-warnings", RETENTION],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
    );
    const line = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as {
      alive: number;
      hung: number;
      outcomes: ReadonlyArray<unknown>;
    };
    expect(line.hung).toBe(3);
    expect(line.outcomes).toEqual(
      Array(3).fill({ _tag: "Unavailable", status: 503, what: "budget" }),
    );
    expect(line.alive).toBe(0);
  }, 60_000);
});
