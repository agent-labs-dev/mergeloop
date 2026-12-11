// Whatever throws inside a run, at any point it calls back, on its first call or a later one, while
// its CLI runs or once it has exited: the run's promise settles, once, failing and naming that
// point; the CLI's whole group is stopped before it does; the transcript is closed with only whole
// lines in it; and nothing escapes as an uncaught exception or an unhandled rejection. Each case
// runs a real CLI that would run on, so "stopped" is seen, not assumed.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Cli from "../../src/agent/cli.ts";

/** CLIs that would run on: each writes its group's leader's pid first. */
const RUNS = {
  // Prints an event, and a line on stderr, every 20 ms, for ever.
  running: "echo $$ > pid; while :; do echo '{}'; echo e >&2; sleep 0.02; done",
  // Exits at once; what it started holds its output open, and runs on.
  exiting: "echo $$ > pid; sleep 60 & echo '{}'; echo e >&2; exit 0",
  // Exits at once; what it started closes its output, and runs on.
  closing: "echo $$ > pid; sleep 60 >/dev/null 2>&1 & echo '{}'; exit 0",
  // Exits at once; what it started prints after, and runs on.
  after:
    "echo $$ > pid; (sleep 0.2; echo '{}'; echo '{}'; echo '{}'; echo e >&2; sleep 60) & exit 0",
} as const;
type Run = keyof typeof RUNS;

type Case = {
  readonly point: Cli.Point;
  readonly run: Run;
  readonly n: number;
  readonly afterExit?: boolean;
  /** The transcript as a stream: slow, or failing. */
  readonly transcript?: "slow" | "failing";
  readonly timeoutMs?: number;
};

const CASES: ReadonlyArray<Case> = [
  ...(["stdout", "stderr", "transcript write", "event handler"] as const).flatMap((point) => [
    { point, run: "running" as const, n: 1 },
    { point, run: "running" as const, n: 3 },
    { point, run: "after" as const, n: 1, afterExit: true },
  ]),
  { point: "exit", run: "exiting", n: 1 },
  { point: "exit", run: "closing", n: 1 },
  { point: "stdout end", run: "closing", n: 1 },
  { point: "drain wait", run: "exiting", n: 1 },
  { point: "timeout", run: "running", n: 1, timeoutMs: 500 },
  { point: "the cut", run: "running", n: 1, timeoutMs: 500 },
  { point: "the cut", run: "exiting", n: 1 },
  { point: "transcript drain", run: "running", n: 1, transcript: "slow" },
  { point: "transcript drain", run: "running", n: 3, transcript: "slow" },
  { point: "transcript error", run: "running", n: 1, transcript: "failing" },
];

const transcriptOf = (how: Case["transcript"]) =>
  how === "slow"
    ? new Writable({
        highWaterMark: 1,
        write(_chunk, _enc, done) {
          setTimeout(done, 5);
        },
      })
    : new Writable({
        write(_chunk, _enc, done) {
          done(new Error("no space left on device"));
        },
      });

const escaped: Array<unknown> = [];
const onUncaught = (e: unknown) => escaped.push(e);
process.on("uncaughtException", onUncaught);
process.on("unhandledRejection", onUncaught);
afterEach(() => {
  Cli.faults.at = undefined;
});

describe("a run that something inside throws in", () => {
  for (const c of CASES)
    it(`at ${c.point}, call ${c.n}${c.afterExit ? " after its CLI exited" : ""}, ${c.run}${c.transcript ? `, ${c.transcript} transcript` : ""}`, async () => {
      const d = mkdtempSync(join(tmpdir(), "cli-faults-"));
      const before = escaped.length;
      let thrown = 0;
      Cli.faults.at = (point, n, exited) => {
        if (point !== c.point || n < c.n || thrown > 0) return;
        if (c.afterExit === true && !exited) return;
        thrown++;
        throw new Error(`injected at ${point}`);
      };
      try {
        const path = join(d, "transcript.jsonl");
        const settled = await Cli.stream(
          {
            command: "sh",
            args: ["-c", RUNS[c.run]],
            cwd: d,
            env: { PATH: process.env.PATH ?? "" },
          },
          "fake",
          c.timeoutMs ?? 20_000,
          c.transcript === undefined ? path : transcriptOf(c.transcript),
          () => undefined,
        ).then(
          (ended) => ({ ended }),
          (e: unknown) => ({ error: e as Error }),
        );
        // It threw where asked, and the run failed saying so.
        expect(thrown).toBe(1);
        expect("error" in settled, JSON.stringify(settled)).toBe(true);
        expect((settled as { error: Error }).error.message).toContain(`${c.point} failed`);
        // Its whole group was stopped before it settled.
        const pid = Number(readFileSync(join(d, "pid"), "utf8"));
        expect(() => process.kill(-pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
        // Its transcript is closed with whole lines only.
        if (c.transcript === undefined && existsSync(path)) {
          const text = readFileSync(path, "utf8");
          expect(text === "" || text.endsWith("\n")).toBe(true);
          for (const l of text.split("\n").slice(0, -1)) expect(l).toBe("{}");
        }
        // Nothing escaped.
        await new Promise((r) => setTimeout(r, 50));
        expect(escaped.slice(before)).toEqual([]);
      } finally {
        try {
          process.kill(-Number(readFileSync(join(d, "pid"), "utf8")), "SIGKILL");
        } catch {
          // Stopped already, as it should be.
        }
        rmSync(d, { recursive: true, force: true });
      }
    }, 30_000);

  it("names a spawn that fails, and starts nothing", async () => {
    Cli.faults.at = (point) => {
      if (point === "spawn error") throw new Error("injected at spawn error");
    };
    const d = mkdtempSync(join(tmpdir(), "cli-faults-"));
    const e = await Cli.stream(
      { command: join(d, "none"), args: [], cwd: d, env: {} },
      "fake",
      5_000,
      join(d, "t.jsonl"),
      () => undefined,
    ).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(e?.message).toContain("spawn error failed");
    rmSync(d, { recursive: true, force: true });
  });
});
