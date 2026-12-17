// Nine agent CLIs at once, as a review's panels seat them: real child processes, each printing as
// fast as it can, streamed through the Claude driver to transcripts on disk. What the program holds
// stays bounded however much they print: each CLI's output waits while its transcript is behind.
// What is measured is what is live: the heap and the memory outside it (Buffers among it) after a
// full collection, and after the collector has let go of what it found dead, every 50 ms. What they
// print makes garbage the collector takes when it runs, which is not held; nor is a dead Buffer
// whose memory the collector frees on a thread of its own, which is why each sample collects, waits
// a turn, and collects again before it reads.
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
/**
 * What nine at once may add to the program's live heap and buffers, at their peak. Measured over
 * twenty runs in a row: 3.9 to 4.5 MiB. The bound is over three times the most: well clear of any run,
 * and far under what one CLI prints (32 MiB), which an unpaused CLI would pile up.
 */
const HELD_MAX = 16 * MiB;

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/**
 * The heap and the memory outside it still live after a full collection: `external` counts every
 * Buffer's memory already (`arrayBuffers` is a part of it, not more). Collected, then a turn for
 * the collector to free what it found dead, then collected again.
 */
const held = async () => {
  gc();
  await new Promise((done) => setImmediate(done));
  gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.external;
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
      const before = await held();
      let peak = before;
      let running = true;
      const sampler = (async () => {
        while (running) {
          peak = Math.max(peak, await held());
          await new Promise((done) => setTimeout(done, 50));
        }
      })();
      const runs = await Promise.all(
        Array.from({ length: 9 }, (_, i) =>
          Claude.resolve(config, dir, "p", "Read", join(dir, `t${i}.jsonl`), {
            PATH: `${dir}:/usr/bin:/bin`,
            HOME: dir,
          }),
        ),
      );
      running = false;
      await sampler;
      peak = Math.max(peak, await held());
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
