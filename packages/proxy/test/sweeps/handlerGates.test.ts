// At every await of every path the handler goes (`PATHS`), what a call retains of its request is
// at most what `Bodies` counts for it, plus room for the runtime: one fresh process per path
// (`heap/handlerGates.ts`), paused at each of its awaits in turn, its heap collected there. The
// awaits are the path's own port calls, found by running it; the last tests fail if a method of
// `Held`, or a port of the record, is reached by no path.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Held } from "../../src/handler.ts";
import { memoryRecord } from "../../src/job.ts";
import { PATHS } from "../handlerPathRun.ts";

/** Room for the runtime's own buffers: a second copy of a 7 MiB body is far past it. */
const SLACK = 1024 * 1024;

interface Measured {
  readonly path: string;
  readonly names: ReadonlyArray<string>;
  readonly gates: ReadonlyArray<{
    trigger: string;
    from: number;
    at: number;
    name: string;
    counted: number;
    retained: number;
  }>;
  readonly held: ReadonlyArray<string>;
}

const measured: Array<Measured> = [];

describe("a call retains no more of its request than is counted, at every await of every path", () => {
  for (const path of PATHS)
    it(path, () => {
      const out = execFileSync(
        process.execPath,
        [
          "--expose-gc",
          "--experimental-transform-types",
          "--no-warnings",
          fileURLToPath(new URL("../heap/handlerGates.ts", import.meta.url)),
          path,
        ],
        { encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024 },
      );
      const m = JSON.parse(out.trim().split("\n").at(-1) ?? "") as Measured;
      measured.push(m);
      expect(m.gates.length).toBeGreaterThan(0);
      for (const g of m.gates)
        expect([path, g.trigger, g.from, g.at, g.name, g.retained <= g.counted + SLACK]).toEqual([
          path,
          g.trigger,
          g.from,
          g.at,
          g.name,
          true,
        ]);
      // Every await of the path untouched was paused at.
      console.log(JSON.stringify({ path, awaits: m.names.length, measured: m.gates.length }));
      const untouched = m.gates.filter((g) => g.trigger === "none").map((g) => g.name);
      expect(untouched.slice(0, m.names.length)).toEqual(m.names);
    }, 300_000);

  it("visits every path, and every method of `Held`", () => {
    expect(measured.map((m) => m.path)).toEqual([...PATHS]);
    const reached = new Set(measured.flatMap((m) => m.held));
    const methods = Object.getOwnPropertyNames(Held.prototype).filter((n) => n !== "constructor");
    expect(methods.filter((n) => !reached.has(n))).toEqual([]);
  });

  it("pauses at every port of the record, and every other await the handler makes", () => {
    const gated = new Set(measured.flatMap((m) => m.gates.map((g) => g.name)));
    const record = Object.keys(memoryRecord(undefined).record).map((k) =>
      k === "settle" || k === "cut" ? k : `record.${k}`,
    );
    // The proxy's other ports, as `handlerPathRun.ts` gives them: the credential, the bodies, the
    // clock's waits, the provider, the upload and the provider's answer read.
    const others = [
      "credential",
      "bodies.acquire",
      "clock.sleep",
      "fetch",
      "body.read",
      "answer.read",
    ];
    expect([...record, ...others].filter((n) => !gated.has(n))).toEqual([]);
  });
});
