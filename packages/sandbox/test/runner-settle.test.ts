// The result waits for the attempt's model calls to settle once its container is known stopped:
// told at once with none in flight, else once a check finds none, or at the bound (`SETTLE_MS`),
// whatever is still in flight then.
//
// On purpose unlike the Rust: its executor read the job's result as soon as the job said done
// (`RemoteExecutor::run`), and kept no record of the job's model calls to wait on.
import { describe, expect, it } from "@effect/vitest";
import type * as J from "../src/job.ts";
import * as R from "../src/runner.ts";
import { requestOf } from "./support/request.ts";

type Make = (j: R.Job) => R.Event;

const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
};

const runOf = (j: R.Job) => {
  const p = j.phase as { run?: number };
  return p.run ?? j.runs;
};
const id = (j: R.Job) => ({ attempt: j.attempt, run: runOf(j) });
const ev = {
  lease: (j: R.Job): R.Event => ({ _tag: "LeaseAcquired", attempt: j.attempt }),
  pr: (j: R.Job): R.Event => ({ _tag: "PrRead", attempt: j.attempt, pr }),
  fetched: (j: R.Job): R.Event => ({ _tag: "SpecFetched", ...id(j) }),
  done: (j: R.Job): R.Event => ({
    _tag: "Done",
    ...id(j),
    result: { _tag: "Output", output: "o" },
  }),
  cancel: (j: R.Job): R.Event => ({ _tag: "Cancel", digest: j.digest }),
  alarm: (): R.Event => ({ _tag: "Alarm" }),
  /** The run found stopped, `inFlight` of the attempt's calls in flight as it was heard. */
  stopped:
    (inFlight?: number): Make =>
    (j) => ({
      _tag: "ContainerStatus",
      ...id(j),
      check: j.checks,
      running: false,
      ...(inFlight === undefined ? {} : { inFlight }),
    }),
};

/** A job from 0, each event made from the job as it then is, at its time; the last step's out. */
const drive = (task: J.Request["task"], ...steps: ReadonlyArray<Make | [number, Make]>) => {
  let { job, effects } = R.step(
    undefined,
    { _tag: "Start", request: requestOf(task), digest: "d", attempt: 1 },
    0,
  );
  let now = 0;
  for (const s of steps) {
    const [at, make] = Array.isArray(s) ? s : [now, s];
    now = at;
    if (job === undefined) throw new Error("no job");
    ({ job, effects } = R.step(job, make(job), now));
  }
  if (job === undefined) throw new Error("no job");
  return { job, last: effects.map((c) => c._tag), now };
};

/** A review run to its done, its container being stopped, at `T`. */
const T = 60_000;
const ended: Array<Make | [number, Make]> = [ev.lease, ev.pr, ev.fetched, [T, ev.done]];

describe("the result waits for the attempt's calls to settle", () => {
  it("is told at once when its stopped container leaves none in flight, or none is said", () => {
    for (const inFlight of [0, undefined]) {
      const { job, last } = drive("review", ...ended, ev.stopped(inFlight));
      expect(R.stateOf(job), String(inFlight)).toBe("Notifying");
      expect(last).toContain("Deliver");
    }
  });

  it("holds while calls are in flight, checks again on its tick, and is told at none", () => {
    const held = drive("review", ...ended, ev.stopped(2));
    expect(held.job.phase).toMatchObject({ _tag: "Stopping", settleBy: T + R.SETTLE_MS });
    expect(held.last).not.toContain("Deliver");
    expect(R.nextAlarm(held.job, T)).toBe(T + R.STOP_TICK_MS);
    // Its tick asks again; one still in flight changes nothing, the bound included.
    const tick = drive("review", ...ended, ev.stopped(2), [T + R.STOP_TICK_MS, ev.alarm]);
    expect(tick.last).toContain("CheckContainer");
    const still = drive(
      "review",
      ...ended,
      ev.stopped(2),
      [T + R.STOP_TICK_MS, ev.alarm],
      ev.stopped(1),
    );
    expect(still.job.phase).toMatchObject({ _tag: "Stopping", settleBy: T + R.SETTLE_MS });
    expect(still.last).toEqual([]);
    const told = drive(
      "review",
      ...ended,
      ev.stopped(2),
      [T + R.STOP_TICK_MS, ev.alarm],
      ev.stopped(0),
    );
    expect(R.stateOf(told.job)).toBe("Notifying");
    expect(told.last).toContain("Deliver");
  });

  it("is told at the bound with calls still in flight, by its tick or by a check", () => {
    const bound = T + R.SETTLE_MS;
    const before = drive("review", ...ended, ev.stopped(3), [bound - 1, ev.alarm]);
    expect(R.stateOf(before.job)).toBe("Stopping");
    expect(R.nextAlarm(before.job, bound - 1)).toBe(bound);
    const byTick = drive("review", ...ended, ev.stopped(3), [bound, ev.alarm]);
    expect(R.stateOf(byTick.job)).toBe("Notifying");
    expect(byTick.last).toContain("Deliver");
    const byCheck = drive(
      "review",
      ...ended,
      ev.stopped(3),
      [bound - 1, ev.alarm],
      [bound, ev.stopped(3)],
    );
    expect(R.stateOf(byCheck.job)).toBe("Notifying");
  });

  it("waits the same after a stop the machine had to ask for, its bound from the stop", () => {
    // Cancelled while it runs: stopped, then the stop confirmed with a call in flight.
    const held = drive(
      "review",
      ev.lease,
      ev.pr,
      ev.fetched,
      [T, ev.cancel],
      [T + 1, ev.stopped(1)],
    );
    expect(held.job.phase).toMatchObject({ _tag: "Stopping", settleBy: T + 1 + R.SETTLE_MS });
    const told = drive(
      "review",
      ev.lease,
      ev.pr,
      ev.fetched,
      [T, ev.cancel],
      [T + 1, ev.stopped(1)],
      [T + 1 + R.SETTLE_MS, ev.alarm],
    );
    expect(told.job.phase).toMatchObject({
      _tag: "Notifying",
      result: { _tag: "Failure", failure: "Cancelled" },
    });
  });

  it("does not wait when the stopped container's job goes on to another phase", () => {
    // A fix's JobBox done: the Publisher is next, the calls' settling no concern of the result's.
    const { job, last } = drive("fix", ...ended, ev.stopped(2));
    expect(R.stateOf(job)).toBe("Publishing:booting");
    expect(last).toContain("StartContainer");
  });
});
