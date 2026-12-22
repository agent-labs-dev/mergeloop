// The result is told from one place, and that place waits: every way a job ends goes to `Settling`,
// and `step`'s gate tells the result from there only once none of the attempt's calls is in flight
// by the facts its own step read, or once the bound (`SETTLE_MS`) from the last container's stop has
// passed. While it waits, it only waits: its tick asks nothing of the world.
//
// On purpose unlike the Rust: its executor read the job's result as soon as the job said done
// (`RemoteExecutor::run`), and kept no record of the job's model calls to wait on.
import { describe, expect, it } from "@effect/vitest";
import type * as J from "../src/job.ts";
import * as R from "../src/runner.ts";
import { requestOf } from "../src/testing.ts";

type Make = (j: R.Job) => R.Event;
const SHA = "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0";
const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: SHA,
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
};
const runOf = (j: R.Job) => (j.phase as { run?: number }).run ?? j.runs;
const id = (j: R.Job) => ({ attempt: j.attempt, run: runOf(j) });
const counter = (j: R.Job, k: "updates" | "reads") => (j.phase._tag === "Moving" ? j.phase[k] : 0);

/** Every event the machine takes, made from the job as it is. */
const EVENTS: Record<Exclude<R.Event["_tag"], "Start">, Make> = {
  Alarm: () => ({ _tag: "Alarm" }),
  Cancel: (j) => ({ _tag: "Cancel", digest: j.digest }),
  LeaseAcquired: (j) => ({ _tag: "LeaseAcquired", attempt: j.attempt }),
  AtCapacity: (j) => ({ _tag: "AtCapacity", attempt: j.attempt }),
  GitHubUnavailable: (j) => ({ _tag: "GitHubUnavailable", attempt: j.attempt }),
  PrRead: (j) => ({ _tag: "PrRead", attempt: j.attempt, pr }),
  NotStarted: (j) => ({ _tag: "NotStarted", ...id(j) }),
  SpecFetched: (j) => ({ _tag: "SpecFetched", ...id(j) }),
  PublisherFetched: (j) => ({ _tag: "PublisherFetched", ...id(j) }),
  Done: (j) => ({ _tag: "Done", ...id(j), result: { _tag: "Output", output: "o" } }),
  Prepared: (j) => ({ _tag: "Prepared", ...id(j), report: { _tag: "Conflict" } }),
  Published: (j) => ({ _tag: "Published", ...id(j), report: { _tag: "Created", created: "n" } }),
  ContainerStatus: (j) => ({ _tag: "ContainerStatus", ...id(j), check: j.checks, running: false }),
  UpdateSent: (j) => ({ _tag: "UpdateSent", attempt: j.attempt, update: counter(j, "updates") }),
  StartSent: (j) => ({ _tag: "StartSent", ...id(j) }),
  ContainerStarted: (j) => ({ _tag: "ContainerStarted", ...id(j) }),
  StartRefused: (j) => ({ _tag: "StartRefused", ...id(j) }),
  RunsDestroyed: (j) => ({ _tag: "RunsDestroyed", ...id(j) }),
  BranchUpdated: (j) => ({
    _tag: "BranchUpdated",
    attempt: j.attempt,
    update: counter(j, "updates"),
  }),
  BranchUpdateFailed: (j) => ({
    _tag: "BranchUpdateFailed",
    attempt: j.attempt,
    update: counter(j, "updates"),
  }),
  BranchRead: (j) => ({
    _tag: "BranchRead",
    attempt: j.attempt,
    read: counter(j, "reads"),
    sha: SHA,
  }),
  Ack: (j) => ({ _tag: "Ack", attempt: j.attempt }),
  DeliveryFailed: (j) => ({ _tag: "DeliveryFailed", attempt: j.attempt }),
};
/** Each event at its time: now, or with the clock moved past each of the machine's deadlines. */
const GAPS = [0, R.TICK_MS, R.BOOT_MS, R.MOVE_MS + R.CONFIRM_MS, R.RUN_MS, R.JOB_CEILING_MS];
const JOBS: ReadonlyArray<Partial<J.Request> & { task: J.Request["task"] }> = [
  { task: "review" },
  { task: "fix" },
  { task: "fix", publishMode: "createOnly" },
  { task: "rebase" },
  { task: "rebase", agent: false },
];
const busy = (j: R.Job): R.Facts => ({ attempt: j.attempt, inFlight: 1 });
const TELLS = new Set(["Revoke", "ReleaseLease", "Deliver"]);
const tags = (o: { readonly effects: ReadonlyArray<R.Command> }) => o.effects.map((c) => c._tag);

/**
 * Every step the machine takes, by breadth from each job's start, that ends the job: the record
 * before it, the event, its time, and where it went with no calls in flight.
 */
const endings = () => {
  const found: Array<{ job: R.Job; e: R.Event; now: number; to: string }> = [];
  for (const more of JOBS) {
    const start = R.step(
      undefined,
      {
        _tag: "Start",
        request: requestOf(more.task, more),
        digest: "d",
        attempt: 1,
      },
      0,
    );
    let frontier: Array<[R.Job, number]> = [[start.job as R.Job, 0]];
    const seen = new Set<string>();
    for (let depth = 0; depth < 24 && frontier.length > 0; depth++) {
      const next: Array<[R.Job, number]> = [];
      for (const [job, now] of frontier) {
        const from = R.stateOf(job);
        if (from === "Notifying" || from === "Delivered" || from === "Undeliverable") continue;
        for (const make of Object.values(EVENTS))
          for (const gap of GAPS) {
            const at = now + gap;
            const e = make(job);
            const o = R.step(job, e, at);
            if (o.job === undefined) continue;
            if (R.stateOf(o.job) === "Notifying") {
              found.push({ job, e, now: at, to: "Notifying" });
              continue;
            }
            // One record of each state and run, at the first time it is reached.
            const key = `${R.stateOf(o.job)} ${o.job.runs}`;
            if (seen.has(key)) continue;
            seen.add(key);
            next.push([o.job, at]);
          }
      }
      frontier = next;
    }
  }
  return found;
};

describe("the one gate to Notifying", () => {
  const all = endings();
  const ways = new Set(all.map(({ job, e }) => `${R.stateOf(job)} ${e._tag}`));

  it("is crossed by every way a job ends, each found by the machine's own events", () => {
    // The ways the walk finds, every kind among them: a stop, a box's own, a move, a cancel.
    for (const way of [
      "Stopping ContainerStatus",
      "Running:ending ContainerStatus",
      "Publishing:ending ContainerStatus",
      "Moving:updating BranchUpdated",
      "Moving:confirming BranchRead",
      "Accepting Cancel",
    ])
      expect(ways, way).toContain(way);
    expect(ways.size).toBeGreaterThanOrEqual(12);
  });

  it("holds the result of every ending while a call is in flight, telling nothing", () => {
    for (const { job, e, now } of all) {
      const way = `${R.stateOf(job)} ${e._tag} at ${now}`;
      const held = R.step(job, e, now, busy(job));
      const p = held.job?.phase;
      // Unless the bound from the last stop has already passed.
      const settleBy = (held.job?.stoppedAt ?? now) + R.SETTLE_MS;
      if (now >= settleBy) {
        expect(held.job?.phase._tag, way).toBe("Notifying");
        continue;
      }
      expect(p?._tag, way).toBe("Settling");
      // A step that confirms a stop is the last container's stop: the bound counts from it.
      if (e._tag === "ContainerStatus") expect(held.job?.stoppedAt, way).toBe(now);
      // Its tick is never set past the bound.
      expect(R.nextAlarm(held.job as R.Job, settleBy - 1), way).toBe(settleBy);
      expect(
        tags(held).filter((t) => TELLS.has(t)),
        way,
      ).toEqual([]);
      // Its tick: one still in flight, still held, and nothing asked of the world.
      const settling = held.job as R.Job;
      const tick = R.step(settling, { _tag: "Alarm" }, now + R.STOP_TICK_MS, busy(settling));
      if (now + R.STOP_TICK_MS < settleBy) {
        expect([R.stateOf(tick.job as R.Job), tags(tick)], way).toEqual(["Settling", []]);
        expect(R.nextAlarm(settling, now)).toBe(Math.min(now + R.STOP_TICK_MS, settleBy));
      }
      // None in flight: told, with all the telling's commands.
      const told = R.step(settling, { _tag: "Alarm" }, now + 1, {
        attempt: job.attempt,
        inFlight: 0,
      });
      expect(R.stateOf(told.job as R.Job), way).toBe("Notifying");
      expect(
        tags(told).filter((t) => TELLS.has(t)),
        way,
      ).toEqual(["Revoke", "ReleaseLease", "Deliver"]);
      // At the bound, told whatever is in flight.
      const bound = R.step(settling, { _tag: "Alarm" }, settleBy, busy(settling));
      expect(R.stateOf(bound.job as R.Job), way).toBe("Notifying");
    }
  });

  it("is judged by the record's own attempt's count, never another's", () => {
    for (const { job, e, now } of all.slice(0, 5)) {
      const other = R.step(job, e, now, { attempt: job.attempt + 1, inFlight: 3 });
      expect(R.stateOf(other.job as R.Job)).toBe("Notifying");
    }
  });

  it("takes nothing but its tick while settling: a replayed stop changes nothing", () => {
    const ended = all.find(
      ({ job, e }) => R.stateOf(job) === "Stopping" && e._tag === "ContainerStatus",
    );
    if (ended === undefined) throw new Error("no stop found");
    const held = R.step(ended.job, ended.e, ended.now, busy(ended.job)).job as R.Job;
    for (const make of Object.values(EVENTS)) {
      const e = make(held);
      if (e._tag === "Alarm") continue;
      expect(R.step(held, e, ended.now + 1, busy(held)).job, e._tag).toEqual(held);
    }
  });

  it("counts its bound from the last container's stop, however many steps before", () => {
    // A fix: its Publisher stopped at `t`, the branch moved long after: told at once.
    const fix = all.find(
      ({ job, e }) =>
        job.request.task === "fix" &&
        R.stateOf(job) === "Moving:updating" &&
        e._tag === "BranchUpdated",
    );
    if (fix === undefined) throw new Error("no move found");
    const t = fix.job.stoppedAt as number;
    expect(t).toBeDefined();
    const late = R.step(fix.job, fix.e, t + R.SETTLE_MS, busy(fix.job));
    expect(R.stateOf(late.job as R.Job)).toBe("Notifying");
    const early = R.step(fix.job, fix.e, t + R.SETTLE_MS - 1, busy(fix.job));
    expect(early.job?.phase).toMatchObject({ _tag: "Settling", settleBy: t + R.SETTLE_MS });
  });
});
