// The runner's lifecycle as a pure machine: one test per rule, a walk of every state and event,
// then a model test that drives it through seeded interleavings against a fake world that
// delivers any earlier attempt's or run's message late, holds any check's answer back as long as it
// likes, reissues old commands, and is evicted at any point.
import { describe, expect, it } from "@effect/vitest";
import type * as J from "../src/job.ts";
import * as R from "../src/runner.ts";

const MIN = 60_000;

const request = (more: Partial<J.Request> = {}): J.Request => ({
  requesterTag: "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "head0",
  task: "fix",
  agent: true,
  publishMode: "move",
  ...more,
});

const pr = (more: Partial<J.Pr> = {}): J.Pr => ({
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "head0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  ...more,
});

const tags = (effects: ReadonlyArray<R.Command>) => effects.map((e) => e._tag);
const runOf = (job: R.Job | undefined): number => {
  const p = job?.phase;
  return p !== undefined && "run" in p ? p.run : 0;
};
const id = (job: R.Job) => ({ attempt: job.attempt, run: runOf(job) });

/** An event made from the job it is sent to, so it names that job's attempt and run. */
type Make = (job: R.Job) => R.Event;
const ev = {
  lease: (j: R.Job): R.Event => ({ _tag: "LeaseAcquired", attempt: j.attempt }),
  full: (j: R.Job): R.Event => ({ _tag: "AtCapacity", attempt: j.attempt }),
  pr:
    (more: Partial<J.Pr> = {}): Make =>
    (j) => ({ _tag: "PrRead", attempt: j.attempt, pr: pr(more) }),
  down: (j: R.Job): R.Event => ({ _tag: "GitHubUnavailable", attempt: j.attempt }),
  fetched: (j: R.Job): R.Event => ({ _tag: "SpecFetched", ...id(j) }),
  notStarted: (j: R.Job): R.Event => ({ _tag: "NotStarted", ...id(j) }),
  done:
    (output = "o"): Make =>
    (j) => ({ _tag: "Done", ...id(j), output }),
  status:
    (running: boolean): Make =>
    (j) => ({ _tag: "ContainerStatus", ...id(j), check: j.checks, running }),
  ack: (j: R.Job): R.Event => ({ _tag: "Ack", attempt: j.attempt }),
  deliveryFailed: (j: R.Job): R.Event => ({ _tag: "DeliveryFailed", attempt: j.attempt }),
  cancel: (j: R.Job): R.Event => ({ _tag: "Cancel", digest: j.digest }),
  alarm: (): R.Event => ({ _tag: "Alarm" }),
};

const start = (more: Partial<J.Request> = {}, attempt = 1, digest = "d1"): R.Event => ({
  _tag: "Start",
  request: request(more),
  digest,
  attempt,
});

/** Starts a job at 0, then feeds each event made from the job as it then is, at its time. */
const drive = (more: Partial<J.Request>, ...steps: Array<Make | [number, Make]>) => {
  let { job, effects } = R.step(undefined, start(more), 0);
  const all = [...effects];
  let now = 0;
  for (const s of steps) {
    const [at, make] = Array.isArray(s) ? s : [now, s];
    now = at;
    if (job === undefined) throw new Error("no job");
    ({ job, effects } = R.step(job, make(job), now));
    all.push(...effects);
  }
  return { job, effects: all, last: effects, now };
};
const accepted = [ev.lease, ev.pr()];

describe("step, rule by rule", () => {
  it("accepts after the lease and the PR, and starts the phase's one container", () => {
    const { job, effects } = drive({}, ev.lease, ev.pr());
    expect(tags(effects)).toEqual(["AcquireLease", "ReadPr", "Reply", "StartContainer"]);
    expect(effects[2]).toEqual({ _tag: "Reply", reply: { _tag: "Accepted", acceptedAt: 0 } });
    expect(effects[3]).toMatchObject({
      attempt: 1,
      run: 1,
      container: "jobbox",
      inactivityTimeoutMs: R.JOB_CEILING_MS,
    });
    expect(R.stateOf(job as R.Job)).toBe("Running:booting");
  });

  it("every container command carries the inactivity timeout and names its attempt and run", () => {
    const { effects } = drive({}, ...accepted, ev.fetched, [MIN, ev.alarm], ev.done());
    for (const c of effects.filter(
      (c) => c._tag === "CheckContainer" || c._tag === "StartContainer",
    )) {
      expect(c).toMatchObject({ attempt: 1, run: 1, inactivityTimeoutMs: R.JOB_CEILING_MS });
    }
    expect(tags(effects).filter((t) => t === "CheckContainer").length).toBe(2);
  });

  it("a report before the spec is fetched changes nothing", () => {
    const before = drive({ task: "review" }, ...accepted).job as R.Job;
    expect(R.step(before, ev.done()(before), 1)).toEqual({ job: before, effects: [] });
  });

  it("a late message from an earlier container, or an earlier attempt, changes nothing", () => {
    const first = drive({}, ...accepted, ev.fetched).job as R.Job;
    const late = [
      ev.notStarted(first),
      ev.fetched(first),
      ev.status(false)(first),
      ev.done()(first),
    ];
    // The same attempt's next container, as a phase after this one would start it.
    const second: R.Job = {
      ...first,
      runs: 2,
      phase: {
        _tag: "Running",
        run: 2,
        bootDeadline: R.BOOT_MS,
        deadline: null,
        fetched: false,
      },
    };
    expect([R.stateOf(second), runOf(second)]).toEqual(["Running:booting", 2]);
    for (const e of late) expect(R.step(second, e, 1).job).toBe(second);
    // Run 1's "fetched" does not disarm run 2's boot deadline.
    expect(R.step(second, ev.alarm(), R.BOOT_MS).job?.phase).toMatchObject({
      _tag: "Stopping",
      result: { failure: "BootFailed" },
    });
    const other = { ...id(second), attempt: 0 };
    expect(R.step(second, { _tag: "SpecFetched", ...other }, 1).job).toBe(second);
    expect(R.step(second, { _tag: "Cancel", digest: "d0" }, 1).job).toBe(second);
  });

  it("a retry never meets an earlier attempt's container, even with the same run number", () => {
    const booted = drive({}, ...accepted, [R.BOOT_MS, ev.alarm], ev.status(false));
    const failed = R.step(booted.job, ev.ack(booted.job as R.Job), R.BOOT_MS).job as R.Job;
    expect(failed.phase).toMatchObject({ _tag: "Delivered", result: { failure: "BootFailed" } });
    const second = R.step(failed, start({}, 2), R.BOOT_MS + 1).job as R.Job;
    const refused = R.step(second, ev.full(second), R.BOOT_MS + 1).job;
    expect(refused).toBeUndefined();
    let third = R.step(undefined, start({}, 3), R.BOOT_MS + 2).job as R.Job;
    third = R.step(third, ev.lease(third), R.BOOT_MS + 2).job as R.Job;
    third = R.step(third, ev.pr()(third), R.BOOT_MS + 2).job as R.Job;
    expect(runOf(third)).toBe(1);
    const fromFirst: R.Event = {
      _tag: "ContainerStatus",
      attempt: 1,
      run: 1,
      check: 99,
      running: false,
    };
    expect(R.step(third, fromFirst, R.BOOT_MS + 3).job).toBe(third);
  });

  it("a cancel is taken before the run's result only", () => {
    expect(drive({}, ev.cancel).job?.phase._tag).toBe("Accepting");
    expect(drive({}, ev.lease, ev.cancel).job?.phase._tag).toBe("Accepting");
    expect(drive({}, ...accepted, ev.cancel).job?.phase).toMatchObject({
      _tag: "Stopping",
      result: { failure: "Cancelled" },
    });
    const done = drive(
      { task: "review" },
      ...accepted,
      ev.fetched,
      ev.done("out"),
      ev.cancel,
      ev.status(false),
    );
    expect(done.job?.phase).toMatchObject({
      _tag: "Notifying",
      result: { _tag: "Output", output: "out" },
    });
  });

  it("the run's deadline counts from its spec, not from its container's start", () => {
    const pulled = 4 * MIN + 30_000;
    const fetched = drive({}, ...accepted, [pulled, ev.fetched]);
    const at = (t: number) => R.step(fetched.job, ev.alarm(), t).job?.phase._tag;
    expect(at(pulled + R.RUN_MS - 1)).toBe("Running");
    expect(at(pulled + R.RUN_MS)).toBe("Stopping");
    expect(R.nextAlarm(fetched.job as R.Job, pulled + R.RUN_MS - 1_000)).toBe(pulled + R.RUN_MS);
  });

  it("the alarm wakes for the boot deadline", () => {
    expect(R.nextAlarm(drive({}, ...accepted).job as R.Job, R.BOOT_MS - 1_000)).toBe(R.BOOT_MS);
  });

  it("while a stopped container is awaited the alarm is never in the past", () => {
    const ending = drive({ task: "review" }, ...accepted, ev.fetched, [R.RUN_MS - 1_000, ev.done()])
      .job as R.Job;
    const now = R.RUN_MS + 5_000;
    expect(R.nextAlarm(ending, now)).toBe(now + R.STOP_TICK_MS);
  });

  it("a container still running, or a stale answer, is asked again on the next tick, not at once", () => {
    const stopping = drive({}, ...accepted, ev.cancel).job as R.Job;
    expect(R.step(stopping, ev.status(true)(stopping), 1)).toEqual({ job: stopping, effects: [] });
    expect(
      R.step(
        stopping,
        { _tag: "ContainerStatus", attempt: 1, run: 0, check: 99, running: false },
        1,
      ).job,
    ).toBe(stopping);
    expect(R.nextAlarm(stopping, 1)).toBe(1 + R.STOP_TICK_MS);
    expect(tags(R.step(stopping, ev.alarm(), 1 + R.STOP_TICK_MS).effects)).toEqual([
      "StopContainer",
      "CheckContainer",
    ]);
  });

  describe("telling the requester", () => {
    const told = drive({ task: "review" }, ...accepted, ev.notStarted, ev.status(false));

    it("is done once the container is stopped, with its tokens revoked and its lease freed", () => {
      expect(told.job?.phase._tag).toBe("Notifying");
      expect(told.last).toEqual([
        { _tag: "Revoke", attempt: 1 },
        { _tag: "ReleaseLease", attempt: 1 },
        {
          _tag: "Deliver",
          attempt: 1,
          result: { _tag: "Failure", failure: "NotStarted", reason: "NotStarted" },
        },
      ]);
    });

    it("a failed delivery is tried again after a growing backoff, never at once", () => {
      let job = told.job as R.Job;
      const sent: Array<number> = [];
      for (let t = 0; t < 10 * MIN; t += 1_000) {
        const failed = R.step(job, ev.deliveryFailed(job), t);
        expect(failed.effects).toEqual([]);
        const woke = R.step(failed.job, ev.alarm(), t);
        if (woke.effects.length > 0) sent.push(t);
        job = woke.job as R.Job;
      }
      const gaps = sent.slice(1).map((t, i) => t - (sent[i] as number));
      expect(gaps.length).toBeGreaterThan(2);
      for (let i = 1; i < gaps.length; i++) expect(gaps[i]).toBeGreaterThan(gaps[i - 1] as number);
    });

    it("takes the ack of this attempt only", () => {
      const job = told.job as R.Job;
      expect(R.step(job, { _tag: "Ack", attempt: 0 }, 1).job).toBe(job);
      expect(R.step(job, ev.ack(job), 1).job?.phase._tag).toBe("Delivered");
      // An ack that arrives as the day runs out still delivers: the requester has the result.
      expect(R.step(job, ev.ack(job), R.NOTIFY_FOR_MS).job?.phase._tag).toBe("Delivered");
    });

    it("gives up after a day, on an alarm or a failure, and revokes and releases as it does", () => {
      const job = told.job as R.Job;
      for (const e of [ev.alarm(), ev.deliveryFailed(job)]) {
        const gaveUp = R.step(job, e, R.NOTIFY_FOR_MS);
        expect(gaveUp.job?.phase._tag).toBe("Undeliverable");
        expect(tags(gaveUp.effects)).toEqual(["Revoke", "ReleaseLease"]);
      }
      expect(R.nextAlarm(job, R.NOTIFY_FOR_MS - 1)).toBeLessThanOrEqual(R.NOTIFY_FOR_MS);
    });

    it("purges the record at its time, not before, revoking and releasing once more", () => {
      const delivered = R.step(told.job, ev.ack(told.job as R.Job), 0).job as R.Job;
      expect(R.step(delivered, ev.alarm(), R.PURGE_AFTER_MS - 1).job).toBe(delivered);
      const purged = R.step(delivered, ev.alarm(), R.PURGE_AFTER_MS);
      expect([purged.job, tags(purged.effects)]).toEqual([
        undefined,
        ["Revoke", "ReleaseLease", "Purge"],
      ]);
    });

    it("a start replayed after a delivered 'not started' is a fresh attempt; nothing else is", () => {
      const delivered = R.step(told.job, ev.ack(told.job as R.Job), 0).job as R.Job;
      const again = R.step(delivered, start({ task: "review" }, 2), 5);
      expect([again.job?.attempt, again.effects]).toEqual([
        2,
        [
          { _tag: "Revoke", attempt: 1 },
          { _tag: "ReleaseLease", attempt: 1 },
          { _tag: "AcquireLease", attempt: 2, acceptedAt: 5 },
        ],
      ]);
      expect(R.step(delivered, start({}, 3, "d2"), 5).effects).toEqual([
        { _tag: "Reply", reply: { _tag: "IdReused" } },
      ]);
      const cancelled = drive({}, ...accepted, ev.cancel, ev.status(false));
      const done = R.step(cancelled.job, ev.ack(cancelled.job as R.Job), 1).job;
      expect(R.step(done, start({}, 4), 5).effects).toEqual([
        { _tag: "Reply", reply: { _tag: "Accepted", acceptedAt: 0 } },
      ]);
    });
  });

  it("a rebase, or a fix's result, ends refused here: publishing is the next slice's", () => {
    const refused = { result: { failure: "Refused", reason: "publishing is not in this slice" } };
    expect(drive({ task: "rebase" }, ...accepted).job?.phase).toMatchObject(refused);
    const fix = drive({ task: "fix" }, ...accepted, ev.fetched, ev.done(), ev.status(false));
    expect(fix.job?.phase).toMatchObject({ _tag: "Notifying", ...refused });
  });

  it("accepting: a transient refusal or a stale acceptance leaves nothing but a release", () => {
    expect(drive({}, ev.full).job).toBeUndefined();
    const down = drive({}, ev.lease, ev.down);
    expect([down.job, tags(down.last)]).toEqual([undefined, ["Revoke", "ReleaseLease", "Reply"]]);
    for (const at of [drive({}), drive({}, ev.lease)]) {
      expect(R.step(at.job, ev.alarm(), R.STALE_MS - 1).job).toBe(at.job);
      const stale = R.step(at.job, ev.alarm(), R.STALE_MS);
      expect([stale.job, tags(stale.effects)]).toEqual([undefined, ["Revoke", "ReleaseLease"]]);
    }
    expect(R.step(drive({}).job, start(), 1).effects).toEqual([
      { _tag: "Reply", reply: { _tag: "Refused", reason: "Accepting" } },
    ]);
  });

  describe("an answer is evidence of the moment its check was asked", () => {
    const checkOf = (effects: ReadonlyArray<R.Command>) => {
      const c = effects.find((x) => x._tag === "CheckContainer");
      if (c?._tag !== "CheckContainer") throw new Error("no check");
      return c;
    };
    const answer = (c: { attempt: number; run: number; check: number }, running = false) =>
      ({
        _tag: "ContainerStatus",
        attempt: c.attempt,
        run: c.run,
        check: c.check,
        running,
      }) as const;

    it("checks are numbered on the record, across phases and runs", () => {
      const { effects, job } = drive({}, ...accepted, [MIN, ev.alarm], ev.fetched, ev.done());
      const numbers = effects.flatMap((c) => (c._tag === "CheckContainer" ? [c.check] : []));
      expect([numbers, job?.checks]).toEqual([[1, 2], 2]);
    });

    it("while booting no 'stopped' is believed: its start may yet run; once cancelled, a later check's is", () => {
      const ticked = drive({}, ...accepted, [MIN, ev.alarm]);
      const asked = checkOf(ticked.last);
      expect(R.step(ticked.job, answer(asked), MIN + 1).job).toBe(ticked.job);
      // The start runs again, then the cancel: the earlier answer arrives after both.
      const cancelled = R.step(ticked.job, ev.cancel(ticked.job as R.Job), MIN + 2);
      expect(R.step(cancelled.job, answer(asked), MIN + 3).job).toBe(cancelled.job);
      const stopped = R.step(cancelled.job, answer(checkOf(cancelled.effects)), MIN + 3);
      expect(stopped.job?.phase).toMatchObject({
        _tag: "Notifying",
        result: { failure: "Cancelled" },
      });
    });

    it("a check asked after the spec's fetch is believed; one asked before it is not", () => {
      const before = drive({}, ...accepted, [MIN, ev.alarm]);
      const early = checkOf(before.last);
      const working = R.step(before.job, ev.fetched(before.job as R.Job), MIN).job as R.Job;
      expect(R.step(working, answer(early), MIN + 1).job).toBe(working);
      const ticked = R.step(working, ev.alarm(), 2 * MIN);
      const lost = R.step(ticked.job, answer(checkOf(ticked.effects)), 2 * MIN + 1);
      expect(lost.job?.phase).toMatchObject({ _tag: "Notifying", result: { failure: "Lost" } });
      expect(R.step(ticked.job, answer(checkOf(ticked.effects), true), 2 * MIN + 1).job).toBe(
        ticked.job,
      );
    });
  });

  describe("a deadline is checked against when the event arrived, before it advances anything", () => {
    it("a cancel past the run's deadline ends it as overdue", () => {
      const working = drive({}, ...accepted, ev.fetched).job;
      expect(R.step(working, ev.cancel(working as R.Job), R.RUN_MS).job?.phase).toMatchObject({
        _tag: "Stopping",
        result: { failure: "DeadlineExceeded" },
      });
      expect(R.step(working, ev.cancel(working as R.Job), R.RUN_MS - 1).job?.phase).toMatchObject({
        result: { failure: "Cancelled" },
      });
    });

    it("a result recorded before its deadline stands after it", () => {
      const ending = drive({ task: "review" }, ...accepted, ev.fetched, [R.RUN_MS - 1, ev.done()]);
      const job = ending.job as R.Job;
      const told = R.step(job, ev.status(false)(job), R.RUN_MS + MIN);
      expect(told.job?.phase).toMatchObject({ _tag: "Notifying", result: { _tag: "Output" } });
      expect(tags(R.step(job, ev.alarm(), R.RUN_MS + MIN).effects)).toEqual([
        "StopContainer",
        "CheckContainer",
      ]);
    });

    it("a refusal past a stale acceptance rolls it back the same", () => {
      for (const [steps, refuse] of [
        [[], ev.full],
        [[ev.lease], ev.down],
      ] as const) {
        const { job } = drive({}, ...steps);
        expect(R.step(job, refuse(job as R.Job), R.STALE_MS).effects).toEqual([
          { _tag: "Revoke", attempt: 1 },
          { _tag: "ReleaseLease", attempt: 1 },
        ]);
      }
    });
  });

  it("a command is the job's to run only while it names the current attempt and run", () => {
    const running = drive({}, ...accepted).job as R.Job;
    const startCmd: R.Command = {
      _tag: "StartContainer",
      attempt: 1,
      run: 1,
      container: "jobbox",
      inactivityTimeoutMs: R.JOB_CEILING_MS,
    };
    expect(R.current(running, startCmd)).toBe(true);
    expect(R.current(running, { ...startCmd, run: 2 })).toBe(false);
    expect(R.current(running, { ...startCmd, attempt: 0 })).toBe(false);
    const fetched = R.step(running, ev.fetched(running), 1).job as R.Job;
    expect(R.current(fetched, startCmd)).toBe(false);
    expect(
      R.current(fetched, {
        _tag: "CheckContainer",
        attempt: 1,
        run: 1,
        check: 1,
        inactivityTimeoutMs: 1,
      }),
    ).toBe(true);
    expect(R.current(fetched, { _tag: "ReadPr", attempt: 1 })).toBe(false);
    expect(R.current(drive({}, ev.lease).job, { _tag: "ReadPr", attempt: 1 })).toBe(true);
    expect(R.current(fetched, { _tag: "AcquireLease", attempt: 1, acceptedAt: 0 })).toBe(false);
    expect(R.current(drive({}).job, { _tag: "AcquireLease", attempt: 1, acceptedAt: 0 })).toBe(
      true,
    );
    const result: R.Result = { _tag: "Output", output: "o" };
    expect(R.current(fetched, { _tag: "Deliver", attempt: 1, result })).toBe(false);
    expect(R.current(undefined, { _tag: "ReadPr", attempt: 1 })).toBe(false);
    expect(R.current(undefined, { _tag: "ReleaseLease", attempt: 1 })).toBe(true);
    // Acquiring is for an acceptance not yet leased only.
    expect(
      R.current(drive({}, ev.lease).job, { _tag: "AcquireLease", attempt: 1, acceptedAt: 0 }),
    ).toBe(false);
  });

  it("a purge is the job's to run only once no attempt lives, whatever attempt it names", () => {
    const live = drive({}, ...accepted).job as R.Job;
    expect(R.current(live, { _tag: "Purge", attempt: 1 })).toBe(false);
    expect(R.current(live, { _tag: "Purge", attempt: 0 })).toBe(false);
    expect(R.current(undefined, { _tag: "Purge", attempt: 0 })).toBe(true);
  });

  it("a fresh attempt is numbered after the last: an older start begins nothing, and runs keep growing", () => {
    const told = drive({ task: "review" }, ...accepted, ev.notStarted, ev.status(false));
    const delivered = R.step(told.job, ev.ack(told.job as R.Job), 0).job as R.Job;
    expect(R.step(delivered, start({ task: "review" }, 1), 5).effects).toEqual([
      { _tag: "Reply", reply: { _tag: "Accepted", acceptedAt: 0 } },
    ]);
    const again = R.step(delivered, start({ task: "review" }, 2), 5).job as R.Job;
    expect(again.attempt).toBe(2);
    const booted = R.step(R.step(again, ev.lease(again), 5).job, ev.pr()(again), 5);
    expect(booted.effects.at(-1)).toMatchObject({ _tag: "StartContainer", attempt: 2, run: 2 });
  });
});

// ---------------------------------------------------------------------------------------------
// Every state and every event: accepted, and what it does; or refused, and it changes nothing.

/** A job in each state, and the time it got there. */
const IN: Record<R.State, () => ReturnType<typeof drive>> = {
  Accepting: () => drive({}),
  Leased: () => drive({}, ev.lease),
  "Running:booting": () => drive({}, ...accepted),
  "Running:working": () => drive({}, ...accepted, ev.fetched, ev.alarm),
  "Running:ending": () => drive({}, ...accepted, ev.fetched, ev.done()),
  Stopping: () => drive({}, ...accepted, ev.cancel),
  Notifying: () => drive({}, ...accepted, ev.cancel, ev.status(false)),
  Delivered: () => drive({}, ...accepted, ev.cancel, ev.status(false), ev.ack),
  Undeliverable: () =>
    drive({}, ...accepted, ev.cancel, ev.status(false), [R.NOTIFY_FOR_MS, ev.alarm]),
};

const EVENTS: Record<Exclude<R.Event["_tag"], "Start">, Make> = {
  Alarm: ev.alarm,
  Cancel: ev.cancel,
  LeaseAcquired: ev.lease,
  AtCapacity: ev.full,
  GitHubUnavailable: ev.down,
  PrRead: ev.pr(),
  NotStarted: ev.notStarted,
  SpecFetched: ev.fetched,
  Done: ev.done(),
  ContainerStatus: ev.status(false),
  Ack: ev.ack,
  DeliveryFailed: ev.deliveryFailed,
};

const box = (name: string) => ({
  NotStarted: "Stopping [StopContainer CheckContainer]",
  SpecFetched: `${name}:working []`,
  ContainerStatus: `${name}:booting []`,
  Alarm: `${name}:booting [CheckContainer]`,
});
const STOP = "Stopping [StopContainer CheckContainer]";
const TOLD = "Notifying [Revoke ReleaseLease Deliver]";

/** What each accepted event does, one tick after its state was reached. */
const EXPECTED: Record<R.State, Partial<Record<keyof typeof EVENTS, string>>> = {
  Accepting: {
    LeaseAcquired: "Leased [ReadPr]",
    AtCapacity: "none [ReleaseLease Reply]",
    Alarm: "Accepting []",
  },
  Leased: {
    PrRead: "Running:booting [Reply StartContainer]",
    GitHubUnavailable: "none [Revoke ReleaseLease Reply]",
    Alarm: "Leased []",
  },
  "Running:booting": { ...box("Running"), Cancel: STOP },
  "Running:working": {
    Done: "Running:ending [StopContainer CheckContainer]",
    ContainerStatus: TOLD,
    Alarm: "Running:working [CheckContainer]",
    Cancel: STOP,
  },
  "Running:ending": {
    ContainerStatus: TOLD,
    Alarm: "Running:ending [StopContainer CheckContainer]",
  },
  Stopping: { ContainerStatus: TOLD, Alarm: STOP },
  Notifying: { Ack: "Delivered []", DeliveryFailed: "Notifying []", Alarm: "Notifying []" },
  Delivered: { Alarm: "Delivered []" },
  Undeliverable: { Alarm: "Undeliverable []" },
};

describe("every state and every event", () => {
  for (const state of Object.keys(IN) as Array<R.State>) {
    it(state, () => {
      const { job, now } = IN[state]();
      if (job === undefined) throw new Error("no job");
      expect(R.stateOf(job)).toBe(state);
      for (const [tag, make] of Object.entries(EVENTS) as Array<[keyof typeof EVENTS, Make]>) {
        const e = make(job);
        const next = R.step(job, e, now + 1);
        const expected = EXPECTED[state][tag];
        expect(R.ACCEPTS[state].includes(tag), `${state} ${tag}`).toBe(expected !== undefined);
        if (expected === undefined) {
          expect(next, `${state} refuses ${tag}`).toEqual({ job, effects: [] });
          continue;
        }
        const got = `${next.job === undefined ? "none" : R.stateOf(next.job)} [${tags(next.effects).join(" ")}]`;
        expect(got, `${state} ${tag}`).toBe(expected);
        // The same event about another attempt, run or job changes nothing.
        const others: Array<R.Event> =
          e._tag === "Cancel"
            ? [{ ...e, digest: "other" }]
            : e._tag === "Alarm"
              ? []
              : [
                  { ...e, attempt: e.attempt + 100 },
                  ...("run" in e ? [{ ...e, run: e.run + 1 }] : []),
                ];
        for (const other of others)
          expect(R.step(job, other, now + 1), `${state} ${tag} about another`).toEqual({
            job,
            effects: [],
          });
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------
// The model test.

const random = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const RANK: Record<R.Phase["_tag"], number> = {
  Accepting: 0,
  Running: 2,
  Stopping: 5,
  Notifying: 6,
  Delivered: 7,
  Undeliverable: 7,
};

describe("the runner over interleavings", () => {
  it("one container at a time, never backwards, stopped before told, results true to the world, every path ends", () => {
    const reached = new Map<string, number>();
    const saw = (what: string) => reached.set(what, (reached.get(what) ?? 0) + 1);
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed);
      const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
      const task = pick(["rebase", "fix", "review", "answer"] as const);
      const publishMode = pick(["move", "createOnly"] as const);
      type Box = {
        attempt: number;
        run: number;
        state: "running" | "stopping" | "stopped";
        startedAt: number;
        fetchedAt?: number;
        died: boolean;
      };
      const world = {
        now: 0,
        job: undefined as R.Job | undefined,
        pending: [] as Array<R.Command>,
        history: [] as Array<R.Event>,
        commands: [] as Array<R.Command>,
        boxes: [] as Array<Box>,
        branch: "head0",
        lease: undefined as number | undefined,
        revoked: new Set<number>(),
        told: new Set<number>(),
        delivered: new Map<number, number>(),
        cancelled: new Set<number>(),
        notStarted: new Set<number>(),
        prMoved: new Set<number>(),
        outputs: new Map<number, string>(),
        created: new Map<number, string>(),
        issued: [] as Array<number>,
        startIssued: new Map<string, number>(),
        attempts: 0,
        /** Check answers held back, each true to the moment its check was run. */
        answers: [] as Array<R.Event>,
        log: [] as Array<string>,
      };
      const fail = (why: string) => {
        throw new Error(
          `seed ${seed} (${task}, ${publishMode}): ${why}\n${world.log.slice(-60).join("\n")}`,
        );
      };
      const alive = () => world.boxes.filter((b) => b.state !== "stopped");
      const boxOf = (attempt: number, run: number) =>
        world.boxes.find((b) => b.attempt === attempt && b.run === run);
      /** Checks a result against what the world did. */
      const truthful = (job: R.Job, result: R.Result) => {
        const a = job.attempt;
        if (result._tag === "Output") {
          if (task !== "review" && task !== "answer") fail("an output, with publishing not here");
          if (world.outputs.get(a) !== result.output)
            fail(`output ${result.output} not what the container said`);
          return saw("result output");
        }
        saw(`result ${result.failure}`);
        const last = world.boxes.filter((b) => b.attempt === a).at(-1);
        switch (result.failure) {
          case "Cancelled":
            if (!world.cancelled.has(a)) fail("cancelled with no cancel");
            return;
          case "NotStarted":
            if (!world.notStarted.has(a)) fail("not started, but it said nothing of it");
            return;
          case "Lost":
            if (last?.died !== true) fail("lost a container that did not die");
            return;
          case "BootFailed": {
            const issued = world.startIssued.get(`${a}/${job.runs}`);
            if (issued === undefined || (world.now < issued + R.BOOT_MS && last?.died !== true)) {
              fail("boot failed before its deadline");
            }
            return;
          }
          case "HeadMoved":
            if (!world.prMoved.has(a)) fail("head moved, but it did not");
            return;
          default:
            return;
        }
      };
      const feed = (event: R.Event) => {
        const before = world.job;
        const out = R.step(world.job, event, world.now);
        world.log.push(
          `${world.now} ${JSON.stringify(event).slice(0, 90)} -> ${out.job === undefined ? "none" : R.stateOf(out.job)} [${tags(out.effects)}]`,
        );
        if (event._tag !== "Start" && event._tag !== "Alarm") world.history.push(event);
        const fresh = event._tag === "Start" && out.job?.attempt !== before?.attempt;
        if (fresh) world.attempts++;
        if (
          before !== undefined &&
          out.job !== undefined &&
          !fresh &&
          out.job.attempt === before.attempt
        ) {
          if (RANK[out.job.phase._tag] < RANK[before.phase._tag]) fail("went backwards");
        }
        if (out.job !== undefined && R.nextAlarm(out.job, world.now) < world.now)
          fail("alarm in the past");
        if (
          event._tag === "Cancel" &&
          before !== undefined &&
          out.job?.phase._tag === "Stopping" &&
          before.phase._tag !== "Stopping"
        ) {
          world.cancelled.add(before.attempt);
        }
        if (out.job?.phase._tag === "Notifying" && before?.phase._tag !== "Notifying") {
          if (alive().some((b) => b.attempt === out.job?.attempt))
            fail("told before its container was confirmed stopped");
          truthful(out.job, out.job.phase.result);
        }
        if (out.job?.phase._tag === "Delivered" && before?.phase._tag !== "Delivered") {
          const n = (world.delivered.get(out.job.attempt) ?? 0) + 1;
          world.delivered.set(out.job.attempt, n);
          if (n > 1) fail("delivered twice");
        }
        world.job = out.job;
        for (const c of out.effects) {
          if (c._tag === "StartContainer")
            world.startIssued.set(`${c.attempt}/${c.run}`, world.now);
          world.issued.push(world.now);
          world.commands.push(c);
        }
        world.pending.push(...out.effects);
      };
      /** Runs a command, as the object would: one taken late is run only if still current. */
      const perform = (c: R.Command, honest: boolean, late = false) => {
        // The object checks every command before running it: one queued may be stale already.
        if (!R.current(world.job, c))
          return saw(late ? "late command not run" : "queued command not run");
        switch (c._tag) {
          case "AcquireLease":
            if (!honest && next() < 0.15) return feed({ _tag: "AtCapacity", attempt: c.attempt });
            world.log.push(`  lease ${c.attempt}${late ? " (late)" : ""}`);
            world.lease = c.attempt;
            return feed({ _tag: "LeaseAcquired", attempt: c.attempt });
          case "ReleaseLease":
            world.log.push(`  release ${c.attempt} (held ${world.lease})`);
            if (world.lease === c.attempt) world.lease = undefined;
            return;
          case "Revoke":
            world.revoked.add(c.attempt);
            return;
          case "ReadPr": {
            if (!honest && next() < 0.1)
              return feed({ _tag: "GitHubUnavailable", attempt: c.attempt });
            const record = honest
              ? pr()
              : pick([
                  pr(),
                  pr(),
                  pr(),
                  pr({ headSha: "moved" }),
                  pr({ baseRepoId: 43 }),
                  pr({ headRepoId: 99, headFullName: "x/r" }),
                ]);
            if (record.headSha === "moved") world.prMoved.add(c.attempt);
            return feed({ _tag: "PrRead", attempt: c.attempt, pr: record });
          }
          case "StartContainer": {
            if (c.inactivityTimeoutMs !== R.JOB_CEILING_MS) fail("no inactivity timeout");
            if (boxOf(c.attempt, c.run) !== undefined) return saw("start again ignored");
            if (alive().length > 0) fail(`started run ${c.run} while another runs`);
            saw(`start ${c.container}`);
            world.boxes.push({
              attempt: c.attempt,
              run: c.run,
              state: "running",
              startedAt: world.now,
              died: false,
            });
            if (!honest && next() < 0.1) {
              (world.boxes.at(-1) as Box).state = "stopped";
              world.notStarted.add(c.attempt);
              return feed({ _tag: "NotStarted", attempt: c.attempt, run: c.run });
            }
            return;
          }
          case "StopContainer": {
            const b = boxOf(c.attempt, c.run);
            if (b !== undefined && b.state === "running") b.state = honest ? "stopped" : "stopping";
            return;
          }
          case "CheckContainer": {
            if (c.inactivityTimeoutMs !== R.JOB_CEILING_MS)
              fail("a check without the inactivity timeout");
            const b = boxOf(c.attempt, c.run);
            const answer: R.Event = {
              _tag: "ContainerStatus",
              attempt: c.attempt,
              run: c.run,
              check: c.check,
              running: b !== undefined && b.state !== "stopped",
            };
            // Any answer may arrive arbitrarily late, after anything else has happened.
            if (!honest && next() < 0.3) {
              world.answers.push(answer);
              return saw("check answer held");
            }
            return feed(answer);
          }
          case "Deliver":
            world.told.add(c.attempt);
            return feed(
              honest || next() < 0.6
                ? { _tag: "Ack", attempt: c.attempt }
                : { _tag: "DeliveryFailed", attempt: c.attempt },
            );
          case "Purge":
            // It deletes the record: a live one would be lost.
            if (world.job !== undefined)
              fail(`purged attempt ${c.attempt} while attempt ${world.job.attempt} lives`);
            saw("purged");
            return;
          case "Reply":
            if (c.reply._tag === "Accepted") saw("accepted");
            return;
        }
      };
      /** What the current container says, true to what it is. */
      const containerSays = () => {
        const job = world.job;
        const b = alive().find((x) => x.attempt === job?.attempt && x.state === "running");
        if (job === undefined || b === undefined) return;
        const at = { attempt: b.attempt, run: b.run };
        const phase = job.phase;
        if (b.fetchedAt === undefined) {
          b.fetchedAt = world.now;
          return feed({ _tag: "SpecFetched", ...at });
        }
        if (phase._tag === "Running") {
          const output = `out${b.run}`;
          world.outputs.set(b.attempt, output);
          return feed({ _tag: "Done", ...at, output });
        }
      };

      feed(start({ task, publishMode, agent: next() < 0.8 }, 1));
      for (let step = 0; step < 150; step++) {
        const op = pick([
          ...Array<string>(8).fill("effect"),
          ...Array<string>(3).fill("container"),
          "time",
          "alarm",
          "alarm",
          "evict",
          "cancel",
          "die",
          "late",
          "answer",
          "answer",
          "reissue",
          "settle",
          "replay",
        ]);
        if (op === "effect" && world.pending.length > 0)
          perform(world.pending.shift() as R.Command, false);
        else if (op === "container") containerSays();
        else if (op === "time") world.now += pick([1_000, 30_000, MIN, 5 * MIN, 30 * MIN]);
        else if (op === "alarm" && world.job !== undefined) {
          world.now = R.nextAlarm(world.job, world.now);
          feed({ _tag: "Alarm" });
        } else if (op === "evict") {
          world.pending = [];
          saw("evict");
        } else if (op === "cancel" && world.job !== undefined) {
          feed({ _tag: "Cancel", digest: "d1" });
        } else if (op === "die") {
          const b = alive().at(-1);
          if (b !== undefined && next() < 0.3) {
            b.state = "stopped";
            b.died = true;
            saw("died");
          }
        } else if (op === "late" && world.history.length > 0) {
          feed(pick(world.history));
          saw("late event");
        } else if (op === "answer" && world.answers.length > 0) {
          const i = Math.floor(next() * world.answers.length);
          feed(world.answers.splice(i, 1)[0] as R.Event);
          saw("late check answer");
        } else if (op === "reissue" && world.commands.length > 0) {
          perform(pick(world.commands), false, true);
        } else if (op === "settle") {
          for (const b of world.boxes) if (b.state === "stopping") b.state = "stopped";
        } else if (
          op === "replay" &&
          (world.job === undefined || world.job.phase._tag === "Delivered")
        ) {
          feed(start({ task, publishMode }, step + 2));
        }
      }
      // Every path ends: from here the world is honest; containers stop when told.
      const tailFrom = world.now;
      for (
        let step = 0;
        step < 600 && (world.job !== undefined || world.pending.length > 0);
        step++
      ) {
        if (world.pending.length > 0) {
          perform(world.pending.shift() as R.Command, true);
          continue;
        }
        if (world.job === undefined) break;
        for (const b of world.boxes) if (b.state === "stopping") b.state = "stopped";
        const b = alive().find((x) => x.attempt === world.job?.attempt);
        if (
          b !== undefined &&
          b.fetchedAt === undefined &&
          R.stateOf(world.job).endsWith(":booting")
        ) {
          containerSays();
          continue;
        }
        world.now = R.nextAlarm(world.job, world.now);
        feed({ _tag: "Alarm" });
      }
      if (world.job !== undefined) fail(`never ended: ${R.stateOf(world.job)}`);
      if (alive().length > 0) fail("left a container running");
      // A lease whose record is gone is freed by the slots' reconcile; any other is the job's.
      for (const a of world.told) if (!world.revoked.has(a)) fail(`${a} told but never revoked`);
      if (world.lease !== undefined) {
        // Every release of it was lost to evictions: past its ceiling the slots' reconcile asks,
        // the runner answers "stopped" for an attempt whose containers are, and it is freed.
        if (alive().some((b) => b.attempt === world.lease))
          fail(`${world.lease} held with its container alive`);
        saw("freed by reconcile");
      }
      // No command loops: however the world answers, few commands a minute.
      const perMinute = new Map<number, number>();
      for (const t of world.issued)
        if (t >= tailFrom)
          perMinute.set(Math.floor(t / MIN), (perMinute.get(Math.floor(t / MIN)) ?? 0) + 1);
      for (const [m, n] of perMinute) if (n > 40) fail(`${n} commands in minute ${m}`);
    }
    for (const what of [
      "start jobbox",
      "purged",
      "accepted",
      "evict",
      "late event",
      "late check answer",
      "late command not run",
      "died",
      "result output",
      "result NotStarted",
      "result BootFailed",
      "result Lost",
      "result DeadlineExceeded",
      "result Cancelled",
      "result HeadMoved",
      "result Refused",
    ]) {
      expect(reached.get(what) ?? 0, what).toBeGreaterThan(0);
    }
  });
});
