// Nine agent CLIs at once, as a review's panels seat them: real child processes, each printing as
// fast as it can, streamed through the Claude driver to transcripts on disk. What the program holds
// stays bounded however much they print: each CLI's output waits while its transcript is behind.
// What is measured is what is live: the heap and buffers after a collection, every 50 ms. What
// they print makes garbage the collector takes when it runs, which is not held.
import { chmodSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "@effect/vitest";
import * as Claude from "../../src/agent/claude.ts";
import * as Cli from "../../src/agent/cli.ts";

const MiB = 1024 * 1024;
/** What each fake prints before its result: lines of 1,000 bytes and a newline, about 32 MiB. */
const LINES = 33_000;
const PRINTED = LINES * 1_001;
/** What nine at once may add to the program's live heap and buffers, at their peak. */
const HELD_MAX = 48 * MiB;

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** The heap and buffers still live after a collection. */
const held = () => {
  gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.external + m.arrayBuffers;
};

describe("nine CLIs streaming at once", () => {
  it(`hold under ${HELD_MAX / MiB} MiB together while each prints ${Math.round(PRINTED / MiB)} MiB`, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "mergeloop-nine-")));
    const drains = { n: 0 };
    try {
      writeFileSync(
        join(dir, "claude"),
        "#!/bin/sh\n" +
          `yes "$(printf '%01000d' 0)" | head -n ${LINES}\n` +
          `printf '%s\\n' '{"type": "result", "result": "done"}'\n`,
      );
      chmodSync(join(dir, "claude"), 0o755);
      const config: Claude.Config = {
        apiKey: "job-token",
        baseUrl: "http://127.0.0.1:9",
        model: "m",
        effort: "medium",
        timeoutMs: 60_000,
        maxTurns: 5,
      };
      Cli.faults.at = (point) => {
        if (point === "transcript drain") drains.n++;
      };
      const before = held();
      let peak = before;
      const sampler = setInterval(() => {
        peak = Math.max(peak, held());
      }, 50);
      const runs = await Promise.all(
        Array.from({ length: 9 }, (_, i) =>
          Claude.resolve(config, dir, "p", "Read", join(dir, `t${i}.jsonl`), {
            PATH: `${dir}:/usr/bin:/bin`,
            HOME: dir,
          }),
        ),
      );
      clearInterval(sampler);
      peak = Math.max(peak, held());
      for (const [i, run] of runs.entries()) {
        expect(run.outcome, JSON.stringify(run.outcome)).toEqual({ _tag: "Resolved" });
        expect(run.text).toBe("done");
        // Every byte printed reached its transcript.
        expect(statSync(join(dir, `t${i}.jsonl`)).size).toBe(PRINTED + 37);
      }
      // The transcripts fell behind, and the CLIs waited for them.
      expect(drains.n).toBeGreaterThanOrEqual(9);
      const grew = peak - before;
      console.log(
        `nine CLIs printed ${Math.round((9 * PRINTED) / MiB)} MiB; the program held ${(grew / MiB).toFixed(1)} MiB more, live, at its peak; ${drains.n} drains`,
      );
      expect(grew).toBeLessThan(HELD_MAX);
    } finally {
      Cli.faults.at = undefined;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
