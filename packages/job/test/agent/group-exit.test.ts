// How a command ended, as the job program says it: for every exit status and every signal a
// process here can end by, what Node's own spawn says of the same command, through the group's
// holder, through git's runner with and without `exitIsAnswer`, and through an agent CLI's run.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Cli from "../../src/agent/cli.ts";
import * as Group from "../../src/agent/group.ts";
import { fixed } from "../../src/git/arg.ts";
import * as Git from "../../src/git/run.ts";

const PATH = process.env.PATH ?? "";

/** Every status a process can exit with. */
const STATUSES = Array.from({ length: 256 }, (_, n) => n);

/**
 * Every signal number a process can be sent here, but those that stop it, as a stopped process
 * does not end. Whether each ends the process, or is ignored and it exits, is the platform's.
 */
const STOPS = new Set(
  ["SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU"].map((s) => constants.signals[s as NodeJS.Signals]),
);
const SIGNALS = Array.from(
  { length: process.platform === "linux" ? 64 : 31 },
  (_, i) => i + 1,
).filter((n) => !STOPS.has(n));

/** Ends by exiting with `n`. */
const exiting = (n: number) => `exit ${n}`;
/** Sends itself signal `n`; exits 7 if that does not end it. */
const signalled = (n: number) => `kill -${n} $$; exit 7`;

/** A signal by its name: the first the platform lists for its number, or `SIG<n>` when it has none. */
const nameOf = (n: number) =>
  Object.entries(constants.signals).find(([, v]) => v === n)?.[0] ?? `SIG${n}`;

/** How `script` ends, as Node's spawn says it, a signal Node has no name for named as above. */
const truth = (script: string): Group.Exit => {
  const r = spawnSync("/bin/sh", ["-c", script]);
  if (r.signal === null) return { code: r.status, signal: null };
  const n =
    r.signal === ("" as NodeJS.Signals)
      ? Number(/-(\d+)/.exec(script)?.[1])
      : constants.signals[r.signal];
  return { code: null, signal: nameOf(n) as NodeJS.Signals };
};

/** Each of `cases`, a few at a time. */
const each = async <A>(cases: ReadonlyArray<A>, f: (a: A) => Promise<void>) => {
  for (let i = 0; i < cases.length; i += 4) await Promise.all(cases.slice(i, i + 4).map(f));
};

/** How `script` ended, as its group's holder says it; the group stopped after. */
const viaGroup = async (script: string) => {
  const { child, group, exited } = Group.spawn("/bin/sh", ["-c", script], {
    cwd: tmpdir(),
    env: { PATH },
    stdin: "ignore",
  });
  child.stdout?.resume();
  child.stderr?.resume();
  const ended = await exited;
  if (Option.isSome(group)) await Group.stop(group.value);
  return ended;
};

const CASES = [
  ...STATUSES.map((n) => ({ what: `exit ${n}`, script: exiting(n) })),
  ...SIGNALS.map((n) => ({ what: `signal ${n}`, script: signalled(n) })),
];

describe("how a command ended, for every status and every signal", () => {
  it("is what Node's spawn says of it, through the group's holder", async () => {
    const wrong: Array<string> = [];
    await each(CASES, async ({ what, script }) => {
      const got = await viaGroup(script);
      const want = truth(script);
      if (got.code !== want.code || got.signal !== want.signal)
        wrong.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    });
    expect(wrong).toEqual([]);
  }, 300_000);

  it("is git's answer or git's failure, with and without exitIsAnswer", async () => {
    const wrong: Array<string> = [];
    await each(CASES, async ({ what, script }) => {
      const bin = mkdtempSync(join(tmpdir(), "git-exit-"));
      writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, "git"), 0o755);
      const env = { PATH: `${bin}:${PATH}`, HOME: bin };
      const want = truth(script);
      for (const exitIsAnswer of [false, true]) {
        const got = await Git.run({ cwd: tmpdir(), args: fixed("status"), exitIsAnswer }, env).then(
          (r) => ({ answer: r.code }),
          (e: Git.GitFailed) => ({ reason: e.reason, code: e.code }),
        );
        const expected =
          want.signal !== null
            ? { reason: "signal", code: null }
            : want.code === 0 || exitIsAnswer
              ? { answer: want.code }
              : { reason: "exit", code: want.code };
        if (JSON.stringify(got) !== JSON.stringify(expected))
          wrong.push(
            `${what} (${exitIsAnswer}): ${JSON.stringify(got)}, not ${JSON.stringify(expected)}`,
          );
      }
    });
    expect(wrong).toEqual([]);
  }, 300_000);

  it("is an agent CLI's status as Rust's ExitStatus prints it", async () => {
    const wrong: Array<string> = [];
    await each(CASES, async ({ what, script }) => {
      const want = truth(script);
      const n =
        want.signal === null
          ? undefined
          : (constants.signals[want.signal] ?? Number(want.signal.slice(3)));
      const status =
        n === undefined
          ? `exit status: ${want.code}`
          : `signal: ${n}${want.signal !== null && want.signal in constants.signals ? ` (${want.signal})` : ""}`;
      const ended = await Cli.stream(
        { command: "sh", args: ["-c", script], env: { PATH }, cwd: tmpdir() },
        "fake",
        60_000,
        join(mkdtempSync(join(tmpdir(), "cli-exit-")), "t.jsonl"),
        () => undefined,
      );
      if (ended._tag !== "Exited" || ended.status !== status)
        wrong.push(`${what}: ${JSON.stringify(ended)}, not ${status}`);
    });
    expect(wrong).toEqual([]);
  }, 300_000);
});
