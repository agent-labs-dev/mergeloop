// The runner's lifecycle as a pure machine: one test per rule, a walk of every state and event,
// then a model test that drives it through seeded interleavings against a fake world that
// delivers any earlier attempt's or run's message late, holds any check's answer back as long as it
// likes, reissues old commands, and is evicted at any point.
import { describe, expect, it } from "@effect/vitest";
import type * as J from "../src/job.ts";
import * as R from "../src/runner.ts";
import { requestOf } from "../src/testing.ts";

const MIN = 60_000;

const request = (more: Partial<J.Request> = {}): J.Request => requestOf(more.task ?? "fix", more);

const pr = (more: Partial<J.Pr> = {}): J.Pr => ({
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
  ...more,
});

const tags = (effects: ReadonlyArray<R.Command>) => effects.map((e) => e._tag);
const runOf = (job: R.Job | undefined): number => {
  const p = job?.phase;
  return p !== undefined && "run" in p ? p.run : 0;
};
const id = (job: R.Job) => ({ attempt: job.attempt, run: runOf(job) });

/** The job's last update, which an update's answer names. */
const updateOf = (j: R.Job) => (j.phase._tag === "Moving" ? j.phase.updates : 0);

/** An event made from the job it is sent to, so it names that job's attempt and run. */
type Make = (job: R.Job) => R.Event;
const ev = {
  lease: (j: R.Job): R.Event => ({ _tag: "LeaseAcquired", attempt: j.attempt }),
  full: (j: R.Job): R.Event => ({ _tag: "AtCapacity", attempt: j.attempt }),
  pr:
    (more: Partial<J.Pr> = {}): Make =>
    (j) => ({ _tag: "PrRead", attempt: j.attempt, pr: pr(more) }),
  down: (j: R.Job): R.Event => ({ _tag: "GitHubUnavailable", attempt: j.attempt }),
  /** Its container has its spec: the JobBox's from the mailbox, a Publisher's by its own word. */
  fetched: (j: R.Job): R.Event => ({
    _tag: j.phase._tag === "Running" ? "SpecFetched" : "PublisherFetched",
    ...id(j),
  }),
  notStarted: (j: R.Job): R.Event => ({ _tag: "NotStarted", ...id(j) }),
  done:
    (output = "o"): Make =>
    (j) => ({ _tag: "Done", ...id(j), result: { _tag: "Output", output } }),
  clean: (j: R.Job): R.Event => ({
    _tag: "Prepared",
    ...id(j),
    report: { _tag: "Clean", created: "new" },
  }),
  conflict: (j: R.Job): R.Event => ({ _tag: "Prepared", ...id(j), report: { _tag: "Conflict" } }),
  created: (j: R.Job): R.Event => ({
    _tag: "Published",
    ...id(j),
    report: { _tag: "Created", created: "new" },
  }),
  status:
    (running: boolean): Make =>
    (j) => ({ _tag: "ContainerStatus", ...id(j), check: j.checks, running }),
  /** The shell's record of a send of the job's last update. */
  sent: (j: R.Job): R.Event => ({ _tag: "UpdateSent", attempt: j.attempt, update: updateOf(j) }),
  updated: (j: R.Job): R.Event => ({
    _tag: "BranchUpdated",
    attempt: j.attempt,
    update: updateOf(j),
  }),
  updateFailed: (j: R.Job): R.Event => ({
    _tag: "BranchUpdateFailed",
    attempt: j.attempt,
    update: updateOf(j),
  }),
  read:
    (sha: string): Make =>
    (j) => ({
      _tag: "BranchRead",
      attempt: j.attempt,
      read: j.phase._tag === "Moving" ? j.phase.reads : 0,
      sha,
    }),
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
  it("a box still working at the job's ceiling ends there, whatever its own deadline", () => {
    // A rebase's Publisher finds a conflict; its agent's run begins an hour on, so the run's own
    // deadline falls past the job's ceiling.
    const { job } = drive(
      { task: "rebase" },
      ...accepted,
      ev.fetched,
      ev.conflict,
      [59 * MIN, ev.status(false)],
      [60 * MIN, ev.fetched],
      [R.JOB_CEILING_MS, ev.alarm],
    );
    expect(job?.phase).toMatchObject({
      _tag: "Stopping",
      result: { _tag: "Failure", failure: "DeadlineExceeded", reason: "past the job's ceiling" },
    });
  });

  it("no phase is begun at or past the job's ceiling", () => {
    const { job, last } = drive({ task: "rebase" }, ...accepted, ev.fetched, ev.conflict, [
      R.JOB_CEILING_MS,
      ev.status(false),
    ]);
    expect(tags(last)).not.toContain("StartContainer");
    expect(job?.phase).toMatchObject({
      _tag: "Notifying",
      result: { _tag: "Failure", failure: "DeadlineExceeded", reason: "past the job's ceiling" },
    });
  });

  it("ends a run whose files fail their checks as invalid, and publishes nothing", () => {
    const invalid: Make = (j) => ({
      _tag: "Done",
      ...id(j),
      result: { _tag: "Failure", failure: "Invalid", reason: "result.json: no outcome" },
    });
    const { job, last } = drive({}, ...accepted, ev.fetched, invalid, ev.status(false));
    expect(tags(last)).toEqual(["Revoke", "ReleaseLease", "Deliver"]);
    expect(job?.phase).toMatchObject({
      _tag: "Notifying",
      result: { _tag: "Failure", failure: "Invalid", reason: "result.json: no outcome" },
    });
  });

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

  it("a start and a liveness check carry the inactivity timeout; a check that it stopped, none", () => {
    const { effects } = drive({}, ...accepted, ev.fetched, [MIN, ev.alarm], ev.done());
    const checks = effects.filter((c) => c._tag === "CheckContainer");
    for (const c of effects.filter((c) => c._tag === "StartContainer"))
      expect(c).toMatchObject({ attempt: 1, run: 1, inactivityTimeoutMs: R.JOB_CEILING_MS });
    expect(checks).toEqual([
      {
        _tag: "CheckContainer",
        attempt: 1,
        run: 1,
        check: 1,
        inactivityTimeoutMs: R.JOB_CEILING_MS,
      },
      { _tag: "CheckContainer", attempt: 1, run: 1, check: 2 },
    ]);
  });

  it("a report before the spec is fetched changes nothing", () => {
    for (const [task, report] of [
      ["rebase", ev.clean],
      ["review", ev.done()],
    ] as const) {
      const before = drive({ task }, ...accepted).job as R.Job;
      expect(R.step(before, report(before), 1)).toEqual({ job: before, effects: [] });
    }
    const publishing = drive({}, ...accepted, ev.fetched, ev.done(), ev.status(false)).job as R.Job;
    expect(R.stateOf(publishing)).toBe("Publishing:booting");
    expect(R.step(publishing, ev.created(publishing), 1).job).toBe(publishing);
  });

  it("a late message from an earlier container, or an earlier attempt, changes nothing", () => {
    const first = drive({ task: "rebase" }, ...accepted, ev.fetched).job as R.Job;
    const late = [
      ev.notStarted(first),
      ev.fetched(first),
      ev.status(false)(first),
      ev.conflict(first),
    ];
    const second = drive({ task: "rebase" }, ...accepted, ev.fetched, ev.conflict, ev.status(false))
      .job as R.Job;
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

  it("a cancel is taken before the run's result only, from accepting on", () => {
    // Accepting, then leased: the job ends there, no container started, its start answered and
    // its lease released, delivered as a cancelled job is.
    for (const before of [[], [ev.lease]]) {
      const was = drive({}, ...before);
      const c = R.step(was.job, ev.cancel(was.job as R.Job), 1);
      expect(c.job?.phase).toMatchObject({ _tag: "Notifying", result: { failure: "Cancelled" } });
      expect(tags(c.effects)).toEqual(["Reply", "Revoke", "ReleaseLease", "Deliver"]);
      expect(c.effects[0]).toMatchObject({ reply: { _tag: "Accepted" } });
      expect(c.effects.some((e) => e._tag === "StartContainer" || e._tag === "ReadPr")).toBe(false);
    }
    // A cancel of another digest changes nothing, accepting or leased.
    for (const before of [[], [ev.lease]]) {
      const was = drive({}, ...before);
      expect(R.step(was.job, { _tag: "Cancel", digest: "other" }, 1)).toEqual({
        job: was.job,
        effects: [],
      });
    }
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

  it("the Publisher's deadlines count from its start, and the alarm wakes for them", () => {
    const prep = drive({ task: "rebase" }, ...accepted, [MIN, ev.fetched]).job as R.Job;
    expect(R.nextAlarm(prep, R.PREPARE_MS - 10_000)).toBe(R.PREPARE_MS);
    expect(R.step(prep, ev.alarm(), R.PREPARE_MS).job?.phase).toMatchObject({
      result: { failure: "DeadlineExceeded" },
    });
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
        { _tag: "ReleaseLease", attempt: 1, acceptedAt: 0 },
        {
          _tag: "Deliver",
          attempt: 1,
          delivery: 1,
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
          { _tag: "ReleaseLease", attempt: 1, acceptedAt: 0 },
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

  describe("after review", () => {
    it("a cancel after a conflict, while the Publisher stops, ends the job cancelled: no agent starts", () => {
      const conflicted = drive({ task: "rebase" }, ...accepted, ev.fetched, ev.conflict);
      expect(R.stateOf(conflicted.job as R.Job)).toBe("Preparing:conflict");
      const cancelled = drive(
        { task: "rebase" },
        ...accepted,
        ev.fetched,
        ev.conflict,
        ev.cancel,
        ev.status(false),
      );
      expect(cancelled.job?.phase).toMatchObject({
        _tag: "Notifying",
        result: { failure: "Cancelled" },
      });
      expect(cancelled.effects.filter((c) => c._tag === "StartContainer").length).toBe(1);
      // After a clean preparation the result is the Publisher's: a cancel changes nothing.
      const clean = drive({ task: "rebase" }, ...accepted, ev.fetched, ev.clean).job as R.Job;
      expect(R.step(clean, ev.cancel(clean), 1)).toEqual({ job: clean, effects: [] });
    });

    it("a branch answer counts only while one is awaited: a repeated read moves nothing more", () => {
      const reading = drive(
        {},
        ...accepted,
        ev.fetched,
        ev.done(),
        ev.status(false),
        ev.fetched,
        ev.created,
        ev.status(false),
        ev.updateFailed,
        [R.TICK_MS, ev.alarm],
      ).job as R.Job;
      const once = R.step(
        reading,
        ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(reading),
        R.TICK_MS,
      );
      expect(tags(once.effects)).toEqual(["UpdateBranch"]);
      const updating = once.job as R.Job;
      for (let i = 0; i < 5; i++)
        expect(
          R.step(
            updating,
            ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(updating),
            R.TICK_MS,
          ),
        ).toEqual({
          job: updating,
          effects: [],
        });
      expect(R.step(updating, ev.updateFailed(updating), R.TICK_MS).effects).toEqual([]);
    });

    it("publishing's deadline is 20 minutes from the Publisher's start, not the run's 42", () => {
      const publishing = drive(
        {},
        ...accepted,
        ev.fetched,
        [MIN, ev.done()],
        [MIN, ev.status(false)],
        [MIN, ev.fetched],
      ).job as R.Job;
      expect(R.nextAlarm(publishing, MIN + R.PUBLISH_MS - 10_000)).toBe(MIN + R.PUBLISH_MS);
      expect(R.step(publishing, ev.alarm(), MIN + R.PUBLISH_MS).job?.phase).toMatchObject({
        result: { failure: "DeadlineExceeded" },
      });
    });

    it("a branch command is the job's only while it is moving", () => {
      const told = drive({}, ...accepted, ev.cancel, ev.status(false)).job as R.Job;
      const intent = {
        ref: "refs/heads/feat",
        expectedOld: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
        newSha: "new",
      };
      expect(R.current(told, { _tag: "UpdateBranch", attempt: 1, intent, update: 1 }, 2)).toBe(
        false,
      );
      expect(R.current(told, { _tag: "ReadBranch", attempt: 1, ref: intent.ref, read: 1 }, 2)).toBe(
        false,
      );
    });
  });

  describe("publishing", () => {
    const published = (more: Partial<J.Request>, ...then: Array<Make>) =>
      drive(
        more,
        ...accepted,
        ev.fetched,
        ev.done(),
        ev.status(false),
        ev.fetched,
        ev.created,
        ev.status(false),
        ...then,
      );
    const intent = {
      ref: "refs/heads/feat",
      expectedOld: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
      newSha: "new",
    };

    it("a stack layer's commits go back to the adapter; a PR's branch is moved under an intent", () => {
      expect(published({ publishMode: "createOnly" }).job?.phase).toMatchObject({
        _tag: "Notifying",
        result: { _tag: "Output", output: "new" },
      });
      const moved = published({});
      expect(moved.job?.phase).toEqual({
        _tag: "Moving",
        intent,
        deadline: R.MOVE_MS,
        awaiting: "updating",
        reads: 0,
        updates: 1,
        unanswered: [],
      });
      expect(moved.last).toEqual([{ _tag: "UpdateBranch", attempt: 1, intent, update: 1 }]);
    });

    it("a failed update is read on the next tick; GitHub's answer decides", () => {
      const failed = published({}, ev.updateFailed);
      expect(failed.last).toEqual([]);
      expect(R.nextAlarm(failed.job as R.Job, 0)).toBe(R.TICK_MS);
      expect(R.step(failed.job, ev.alarm(), R.TICK_MS).effects).toEqual([
        { _tag: "ReadBranch", attempt: 1, ref: intent.ref, read: 1 },
      ]);
      const read = (sha: string) => published({}, ev.updateFailed, ev.alarm, ev.read(sha));
      expect(read("new").job?.phase).toMatchObject({
        _tag: "Notifying",
        result: { _tag: "Output", output: "new" },
      });
      expect(read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0").last).toEqual([
        { _tag: "UpdateBranch", attempt: 1, intent, update: 2 },
      ]);
      expect(read("else").job?.phase).toMatchObject({ result: { failure: "HeadMoved" } });
    });

    describe("past the move's deadline it stops trying, and GitHub's answer still decides", () => {
      const moving = () => published({}).job as R.Job;
      const told = (o: { job: R.Job | undefined }) =>
        o.job?.phase._tag === "Notifying" ? o.job.phase.result : undefined;
      /** Past the deadline: no update, one last read of the branch. */
      const confirming = (job = moving()) => {
        const o = R.step(job, ev.alarm(), R.MOVE_MS);
        expect(o.effects).toEqual([{ _tag: "ReadBranch", attempt: 1, ref: intent.ref, read: 1 }]);
        expect(R.stateOf(o.job as R.Job)).toBe("Moving:confirming");
        return o.job as R.Job;
      };

      it("an update's success that arrives after the deadline is a success", () => {
        const late = R.step(moving(), ev.updated(moving()), R.MOVE_MS + MIN);
        expect(told(late)).toEqual({ _tag: "Output", output: "new" });
        const c = confirming();
        expect(told(R.step(c, ev.updated(c), R.MOVE_MS + 1))).toEqual({
          _tag: "Output",
          output: "new",
        });
      });

      it("a lost update with the branch at our commit is a success", () => {
        const c = confirming();
        expect(told(R.step(c, ev.read("new")(c), R.MOVE_MS + 1))).toEqual({
          _tag: "Output",
          output: "new",
        });
        // A failed update past the deadline is not retried: it is read.
        const failed = R.step(moving(), ev.updateFailed(moving()), R.MOVE_MS);
        expect(tags(failed.effects)).toEqual(["ReadBranch"]);
        const j = failed.job as R.Job;
        expect(told(R.step(j, ev.read("new")(j), R.MOVE_MS + 1))).toMatchObject({
          output: "new",
        });
      });

      it("no update is tried past the deadline: a read at the old head then is read once more", () => {
        const failed = R.step(published({}, ev.updateFailed).job, ev.alarm(), R.TICK_MS)
          .job as R.Job;
        expect(R.stateOf(failed)).toBe("Moving:reading");
        const late = R.step(
          failed,
          ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(failed),
          R.MOVE_MS,
        );
        expect(late.effects).toEqual([
          { _tag: "ReadBranch", attempt: 1, ref: intent.ref, read: 2 },
        ]);
        expect(R.stateOf(late.job as R.Job)).toBe("Moving:confirming");
      });

      it("the last read says not moved, or moved by someone else; an earlier read says neither", () => {
        // GitHub refused the update: nothing this job sent can move the branch.
        const refused = R.step(moving(), ev.updateFailed(moving()), 1).job as R.Job;
        const c = confirming(refused);
        expect(
          told(R.step(c, ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(c), R.MOVE_MS + 1)),
        ).toMatchObject({
          failure: "MoveFailed",
        });
        expect(told(R.step(c, ev.read("else")(c), R.MOVE_MS + 1))).toMatchObject({
          failure: "HeadMoved",
        });
        // A read asked before the deadline, while an update could still land, is not the last.
        const early: R.Event = {
          _tag: "BranchRead",
          attempt: 1,
          read: 0,
          sha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
        };
        expect(R.step(c, early, R.MOVE_MS + 1).job).toBe(c);
      });

      it("until every execution sent was refused, the old head proves nothing: unsure at the bound, never failed", () => {
        // The shell sent the update twice, as after an eviction: one refusal answers one of them.
        const once = R.step(moving(), ev.sent(moving()), 1).job as R.Job;
        const twice = R.step(once, ev.sent(once), 2).job as R.Job;
        const c = confirming(twice);
        expect(
          R.step(c, ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(c), R.MOVE_MS + 1).job,
        ).toBe(c);
        const one = R.step(c, ev.updateFailed(c), R.MOVE_MS + 2).job as R.Job;
        const later = R.step(one, ev.alarm(), R.MOVE_MS + R.TICK_MS).job as R.Job;
        expect(
          R.step(
            later,
            ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(later),
            R.MOVE_MS + R.TICK_MS,
          ).job,
        ).toBe(later);
        // However long it waits, with an execution unanswered it ends unsure, never failed.
        const bound = R.MOVE_MS + R.CONFIRM_MS;
        expect(told(R.step(later, ev.alarm(), bound))).toMatchObject({ failure: "MoveUnknown" });
        // The other lands, and answers late: a success.
        expect(told(R.step(later, ev.updated(later), bound - 1))).toMatchObject({ output: "new" });
        // Both refused: a read asked after the last refusal is the last, and says not moved.
        const both = R.step(one, ev.updateFailed(one), R.MOVE_MS + 3).job as R.Job;
        const last = R.step(both, ev.alarm(), R.MOVE_MS + R.TICK_MS).job as R.Job;
        expect(
          told(
            R.step(
              last,
              ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(last),
              R.MOVE_MS + R.TICK_MS,
            ),
          ),
        ).toMatchObject({
          failure: "MoveFailed",
        });
        // A read asked before the last refusal answered proves nothing.
        expect(
          R.step(both, ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(c), R.MOVE_MS + 4).job,
        ).toBe(both);
      });

      it("a refusal answers only an execution of its own update", () => {
        // The first update refused; the second sent, and a late refusal of the first comes again.
        const waiting = R.step(moving(), ev.updateFailed(moving()), 1).job as R.Job;
        const reading = R.step(waiting, ev.alarm(), R.TICK_MS).job as R.Job;
        const second = R.step(
          reading,
          ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(reading),
          R.TICK_MS,
        ).job as R.Job;
        const sent = R.step(second, ev.sent(second), R.TICK_MS).job as R.Job;
        const stale: R.Event = { _tag: "BranchUpdateFailed", attempt: 1, update: 1 };
        const after = R.step(sent, stale, R.TICK_MS + 1).job as R.Job;
        expect(after.phase).toMatchObject({ unanswered: [2] });
        const c = R.step(after, ev.alarm(), R.MOVE_MS).job as R.Job;
        expect(R.stateOf(c)).toBe("Moving:confirming");
        expect(
          R.step(c, ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(c), R.MOVE_MS).job,
        ).toBe(c);
      });

      it("an update the shell never recorded sending was never sent: the old head is not moved", () => {
        const c = confirming();
        expect(
          told(R.step(c, ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(c), R.MOVE_MS)),
        ).toMatchObject({
          failure: "MoveFailed",
        });
      });

      it("a refusal of an earlier update says nothing of the one awaited", () => {
        const waiting = R.step(moving(), ev.updateFailed(moving()), 1).job as R.Job;
        const reading = R.step(waiting, ev.alarm(), R.TICK_MS).job as R.Job;
        const second = R.step(
          reading,
          ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")(reading),
          R.TICK_MS,
        ).job as R.Job;
        expect([R.stateOf(second), second.phase]).toMatchObject([
          "Moving:updating",
          { updates: 2, unanswered: [] },
        ]);
        const stale = R.step(
          second,
          { _tag: "BranchUpdateFailed", attempt: 1, update: 1 },
          R.TICK_MS,
        );
        expect(stale.job).toBe(second);
      });

      it("the last read failing ends it unsure, told as unsure; a late answer is still used", () => {
        const c = confirming();
        const again = R.step(c, ev.alarm(), R.MOVE_MS + R.TICK_MS);
        expect(tags(again.effects)).toEqual(["ReadBranch"]);
        const bound = R.MOVE_MS + R.CONFIRM_MS;
        expect(R.nextAlarm(again.job as R.Job, bound - 1)).toBe(bound);
        expect(told(R.step(again.job, ev.alarm(), bound))).toEqual({
          _tag: "Failure",
          failure: "MoveUnknown",
          reason: "could not tell whether the branch moved",
        });
        const j = again.job as R.Job;
        expect(told(R.step(j, ev.read("new")(j), bound + MIN))).toMatchObject({ output: "new" });
      });
    });

    it("a fork's branch is not moved here", () => {
      const fork = drive(
        { task: "rebase" },
        ev.lease,
        ev.pr({ headRepoId: 99, headFullName: "x/r" }),
        ev.fetched,
        ev.clean,
        ev.status(false),
      );
      expect(fork.job?.phase).toMatchObject({
        result: { failure: "Refused", reason: "fork push" },
      });
    });

    it("a conflict goes to the agent when one is granted, else ends as a conflict", () => {
      const granted = drive(
        { task: "rebase" },
        ...accepted,
        ev.fetched,
        ev.conflict,
        ev.status(false),
      );
      expect(granted.last).toMatchObject([{ _tag: "StartContainer", container: "jobbox", run: 2 }]);
      const alone = drive(
        { task: "rebase", agent: false },
        ...accepted,
        ev.fetched,
        ev.conflict,
        ev.status(false),
      );
      expect(alone.job?.phase).toMatchObject({ result: { failure: "Conflict" } });
    });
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
          { _tag: "ReleaseLease", attempt: 1, acceptedAt: 0 },
        ]);
      }
    });
  });

  describe("the publisher's containers, and the move, keep the same two rules", () => {
    const checkOf = (effects: ReadonlyArray<R.Command>) => {
      const c = effects.find((x) => x._tag === "CheckContainer");
      if (c?._tag !== "CheckContainer") throw new Error("no check");
      return c;
    };
    const answer = (c: { attempt: number; run: number; check: number }): R.Event => ({
      _tag: "ContainerStatus",
      attempt: c.attempt,
      run: c.run,
      check: c.check,
      running: false,
    });
    /** A publisher phase, booting at `t`, with its check asked before its spec's fetch. */
    const booting = {
      Preparing: () => drive({ task: "rebase" }, ...accepted),
      Publishing: () => drive({}, ...accepted, ev.fetched, ev.done(), ev.status(false)),
    };

    for (const [tag, make] of Object.entries(booting)) {
      it(`${tag}: an answer asked before its spec's fetch releases nothing, working, ending or stopping`, () => {
        const ticked = R.step(make().job, ev.alarm(), MIN);
        const early = answer(checkOf(ticked.effects));
        const working = R.step(ticked.job, ev.fetched(ticked.job as R.Job), MIN + 1).job as R.Job;
        const report = tag === "Preparing" ? ev.clean : ev.created;
        for (const job of [
          working,
          R.step(working, report(working), MIN + 2).job,
          R.step(working, ev.cancel(working), MIN + 2).job,
        ]) {
          const late = R.step(job, early, MIN + 3);
          expect(late.job, `${tag} ${job && R.stateOf(job)}`).toBe(job);
        }
      });
    }

    it("a report past the publisher's deadline is overdue, not taken", () => {
      const preparing = drive({ task: "rebase" }, ...accepted, ev.fetched).job as R.Job;
      expect(R.step(preparing, ev.clean(preparing), R.PREPARE_MS).job?.phase).toMatchObject({
        _tag: "Stopping",
        result: { failure: "DeadlineExceeded" },
      });
      const start = drive({}, ...accepted, ev.fetched, ev.done(), ev.status(false));
      const publishing = R.step(start.job, ev.fetched(start.job as R.Job), start.now).job as R.Job;
      const late = R.step(publishing, ev.created(publishing), start.now + R.PUBLISH_MS);
      expect(late.job?.phase).toMatchObject({ result: { failure: "DeadlineExceeded" } });
      // A fetch past its boot deadline is overdue the same.
      expect(
        R.step(start.job, ev.fetched(start.job as R.Job), start.now + R.BOOT_MS).job?.phase,
      ).toMatchObject({ result: { failure: "BootFailed" } });
    });
  });

  describe("a start sent and not yet answered may still bring its run up", () => {
    // Booting, its start sent and unanswered; then cancelled.
    const sent = () => {
      const booting = drive({}, ...accepted).job as R.Job;
      const one = R.step(booting, { _tag: "StartSent", ...id(booting) }, 1).job as R.Job;
      return R.step(one, ev.cancel(one), 2);
    };
    const checkOf = (effects: ReadonlyArray<R.Command>) =>
      effects.find((c) => c._tag === "CheckContainer") as Extract<
        R.Command,
        { _tag: "CheckContainer" }
      >;
    const stopped = (c: { attempt: number; run: number; check: number }): R.Event => ({
      _tag: "ContainerStatus",
      attempt: c.attempt,
      run: c.run,
      check: c.check,
      running: false,
    });

    it("stops it, destroys the run and its starts in flight, and believes only a check after that", () => {
      const s = sent();
      expect(tags(s.effects)).toEqual(["StopContainer", "CheckContainer", "DestroyRuns"]);
      const j = s.job as R.Job;
      // Before the destroy answered, no "stopped" is believed.
      expect(R.step(j, stopped(checkOf(s.effects)), 3).job).toBe(j);
      const d = R.step(j, { _tag: "RunsDestroyed", ...id(j) }, 3).job as R.Job;
      // A check asked before the destroy answered proves nothing either.
      expect(R.step(d, stopped(checkOf(s.effects)), 4).job).toBe(d);
      const later = R.step(d, ev.alarm(), R.STOP_TICK_MS);
      expect(tags(later.effects)).toEqual(["StopContainer", "CheckContainer"]);
      expect(
        R.step(later.job, stopped(checkOf(later.effects)), R.STOP_TICK_MS).job?.phase,
      ).toMatchObject({
        _tag: "Notifying",
        result: { failure: "Cancelled" },
      });
    });

    it("a start answered after the spec's fetch makes a check asked before it prove nothing", () => {
      // Two sends while booting; one brings the run up, and it fetches its spec.
      const booting = drive({}, ...accepted).job as R.Job;
      const one = R.step(booting, { _tag: "StartSent", ...id(booting) }, 1).job as R.Job;
      const two = R.step(one, { _tag: "StartSent", ...id(one) }, 1).job as R.Job;
      const working = R.step(two, ev.fetched(two), 1).job as R.Job;
      // The run dies; a check asked then finds it stopped, its answer slow.
      const ticked = R.step(working, ev.alarm(), R.TICK_MS);
      const asked = checkOf(ticked.effects);
      // The other send brings it up again; both starts answer.
      let j = ticked.job as R.Job;
      for (let i = 0; i < 2; i++)
        j = R.step(j, { _tag: "ContainerStarted", ...id(j) }, R.TICK_MS + 1).job as R.Job;
      expect(j.phase).toMatchObject({ starts: 0 });
      // The slow answer, from before it came up again, proves nothing.
      expect(R.step(j, stopped(asked), R.TICK_MS + 2).job).toBe(j);
    });

    it("counts a send recorded past the boot deadline, then ends the boot", () => {
      const booting = drive({}, ...accepted).job as R.Job;
      const late = R.step(booting, { _tag: "StartSent", ...id(booting) }, R.BOOT_MS);
      expect(late.job?.phase).toMatchObject({ _tag: "Stopping", starts: 1 });
      expect(tags(late.effects)).toEqual(["StopContainer", "CheckContainer", "DestroyRuns"]);
    });

    it("a run with its result asks again on each tick for the destroy, until it answers", () => {
      const booting = drive({}, ...accepted).job as R.Job;
      const sent = R.step(booting, { _tag: "StartSent", ...id(booting) }, 1).job as R.Job;
      const one = R.step(sent, ev.fetched(sent), 1).job as R.Job;
      const done = R.step(one, ev.done()(one), 2);
      expect(tags(done.effects)).toEqual(["StopContainer", "CheckContainer", "DestroyRuns"]);
      const tick = R.step(done.job, ev.alarm(), R.STOP_TICK_MS);
      expect(tags(tick.effects)).toEqual(["StopContainer", "CheckContainer", "DestroyRuns"]);
      const d = R.step(
        tick.job,
        { _tag: "RunsDestroyed", ...id(tick.job as R.Job) },
        R.STOP_TICK_MS,
      ).job;
      expect(tags(R.step(d, ev.alarm(), 2 * R.STOP_TICK_MS).effects)).toEqual([
        "StopContainer",
        "CheckContainer",
      ]);
    });

    it("once every start answered, a check after the last answer is believed, with no destroy", () => {
      const s = sent();
      const j = R.step(s.job, { _tag: "NotStarted", ...id(s.job as R.Job) }, 3).job as R.Job;
      const later = R.step(j, ev.alarm(), R.STOP_TICK_MS);
      expect(tags(later.effects)).toEqual(["StopContainer", "CheckContainer"]);
      expect(
        R.step(later.job, stopped(checkOf(later.effects)), R.STOP_TICK_MS).job?.phase,
      ).toMatchObject({
        _tag: "Notifying",
      });
      // Started: a check asked before that answer proves nothing.
      const up = R.step(s.job, { _tag: "ContainerStarted", ...id(s.job as R.Job) }, 3).job as R.Job;
      expect(R.step(up, stopped(checkOf(s.effects)), 4).job).toBe(up);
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
    expect(R.current(running, startCmd, 2)).toBe(true);
    expect(R.current(running, { ...startCmd, run: 2 }, 2)).toBe(false);
    expect(R.current(running, { ...startCmd, attempt: 0 }, 2)).toBe(false);
    const fetched = R.step(running, ev.fetched(running), 1).job as R.Job;
    expect(R.current(fetched, startCmd, 2)).toBe(false);
    expect(
      R.current(
        fetched,
        {
          _tag: "CheckContainer",
          attempt: 1,
          run: 1,
          check: fetched.checks,
          inactivityTimeoutMs: 1,
        },
        2,
      ),
    ).toBe(true);
    expect(R.current(fetched, { _tag: "ReadPr", attempt: 1 }, 2)).toBe(false);
    expect(R.current(drive({}, ev.lease).job, { _tag: "ReadPr", attempt: 1 }, 2)).toBe(true);
    expect(R.current(fetched, { _tag: "AcquireLease", attempt: 1, acceptedAt: 0 }, 2)).toBe(false);
    expect(R.current(drive({}).job, { _tag: "AcquireLease", attempt: 1, acceptedAt: 0 }, 2)).toBe(
      true,
    );
    expect(R.current(fetched, { _tag: "Deliver", attempt: 1, delivery: 1 }, 2)).toBe(false);
    expect(R.current(undefined, { _tag: "ReadPr", attempt: 1 }, 2)).toBe(false);
    expect(R.current(undefined, { _tag: "ReleaseLease", attempt: 1, acceptedAt: 0 }, 2)).toBe(true);
    // Acquiring is for an acceptance not yet leased only.
    expect(
      R.current(drive({}, ev.lease).job, { _tag: "AcquireLease", attempt: 1, acceptedAt: 0 }, 2),
    ).toBe(false);
  });

  it("begins no phase past the job's ceiling: a run stopped after it ends the job", () => {
    for (const [at, begins] of [
      [R.JOB_CEILING_MS - 1, true],
      [R.JOB_CEILING_MS, false],
    ] as const) {
      // A fix job's run ended with its output; its stop is seen at `at`.
      const s = drive(
        { task: "fix" },
        ...accepted,
        ev.fetched,
        [1_000, ev.done()],
        [at, ev.status(false)],
      );
      const label = `stop seen at ${at}`;
      expect(
        s.last.some((c) => c._tag === "StartContainer"),
        label,
      ).toBe(begins);
      if (begins) expect(R.stateOf(s.job as R.Job), label).toBe("Publishing:booting");
      else
        expect(s.job?.phase, label).toMatchObject({
          _tag: "Notifying",
          result: { _tag: "Failure", failure: "DeadlineExceeded" },
        });
    }
  });

  it("a purge is never sent: the object runs it itself, judged by the attempt it names", () => {
    const live = drive({}, ...accepted).job as R.Job;
    expect(R.current(live, { _tag: "Purge", attempt: 1 }, 2)).toBe(false);
    expect(R.current(undefined, { _tag: "Purge", attempt: 0 }, 2)).toBe(false);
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
  "Preparing:booting": () => drive({ task: "rebase" }, ...accepted),
  "Preparing:working": () => drive({ task: "rebase" }, ...accepted, ev.fetched, ev.alarm),
  "Preparing:ending": () => drive({ task: "rebase" }, ...accepted, ev.fetched, ev.clean),
  "Publishing:booting": () => drive({}, ...accepted, ev.fetched, ev.done(), ev.status(false)),
  "Publishing:working": () =>
    drive({}, ...accepted, ev.fetched, ev.done(), ev.status(false), ev.fetched, ev.alarm),
  "Publishing:ending": () =>
    drive({}, ...accepted, ev.fetched, ev.done(), ev.status(false), ev.fetched, ev.created),
  "Preparing:conflict": () => drive({ task: "rebase" }, ...accepted, ev.fetched, ev.conflict),
  "Moving:updating": () =>
    drive(
      {},
      ...accepted,
      ev.fetched,
      ev.done(),
      ev.status(false),
      ev.fetched,
      ev.created,
      ev.status(false),
    ),
  "Moving:waiting": () =>
    drive(
      {},
      ...accepted,
      ev.fetched,
      ev.done(),
      ev.status(false),
      ev.fetched,
      ev.created,
      ev.status(false),
      ev.updateFailed,
    ),
  "Moving:reading": () =>
    drive(
      {},
      ...accepted,
      ev.fetched,
      ev.done(),
      ev.status(false),
      ev.fetched,
      ev.created,
      ev.status(false),
      ev.updateFailed,
      [R.TICK_MS, ev.alarm],
    ),
  "Moving:confirming": () =>
    drive(
      {},
      ...accepted,
      ev.fetched,
      ev.done(),
      ev.status(false),
      ev.fetched,
      ev.created,
      ev.status(false),
      ev.updateFailed,
      [R.MOVE_MS, ev.alarm],
    ),
  Stopping: () => drive({}, ...accepted, ev.cancel),
  // Stopped with a call in flight, by the facts its step read.
  Settling: () => {
    const d = drive({}, ...accepted, ev.cancel);
    const job = d.job as R.Job;
    const s = R.step(job, ev.status(false)(job), d.now, { attempt: job.attempt, inFlight: 1 });
    return { ...d, job: s.job, effects: [...d.effects, ...s.effects], last: s.effects };
  },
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
  SpecFetched: (j: R.Job): R.Event => ({ _tag: "SpecFetched", ...id(j) }),
  PublisherFetched: (j: R.Job): R.Event => ({ _tag: "PublisherFetched", ...id(j) }),
  Done: ev.done(),
  Prepared: ev.clean,
  Published: ev.created,
  ContainerStatus: ev.status(false),
  UpdateSent: ev.sent,
  StartSent: (j) => ({ _tag: "StartSent", ...id(j) }),
  ContainerStarted: (j) => ({ _tag: "ContainerStarted", ...id(j) }),
  StartRefused: (j) => ({ _tag: "StartRefused", ...id(j) }),
  RunsDestroyed: (j) => ({ _tag: "RunsDestroyed", ...id(j) }),
  BranchUpdated: ev.updated,
  BranchUpdateFailed: ev.updateFailed,
  BranchRead: ev.read("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"),
  Ack: ev.ack,
  DeliveryFailed: ev.deliveryFailed,
};

/** A start's answer, or its record, changes no state: only what is believed of the run. */
const answers = (state: string, more: Record<string, string> = {}) => ({
  ContainerStarted: `${state} []`,
  NotStarted: `${state} []`,
  ...more,
});
const box = (name: string) => ({
  StartSent: `${name}:booting []`,
  ContainerStarted: `${name}:booting []`,
  NotStarted: "Stopping [StopContainer CheckContainer]",
  // The platform's word, later, that a start never ran: started again.
  StartRefused: `${name}:booting [StartContainer]`,
  // Its container's word that it has its spec: the JobBox's from the mailbox, a Publisher's own.
  [name === "Running" ? "SpecFetched" : "PublisherFetched"]: `${name}:working []`,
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
    Cancel: "Notifying [Reply Revoke ReleaseLease Deliver]",
  },
  Leased: {
    PrRead: "Running:booting [Reply StartContainer]",
    GitHubUnavailable: "none [Revoke ReleaseLease Reply]",
    Alarm: "Leased []",
    Cancel: "Notifying [Reply Revoke ReleaseLease Deliver]",
  },
  "Running:booting": { ...box("Running"), Cancel: STOP },
  "Running:working": {
    ...answers("Running:working"),
    Done: "Running:ending [StopContainer CheckContainer]",
    ContainerStatus: TOLD,
    Alarm: "Running:working [CheckContainer]",
    Cancel: STOP,
  },
  "Running:ending": {
    ...answers("Running:ending", { RunsDestroyed: "Running:ending []" }),
    ContainerStatus: "Publishing:booting [StartContainer]",
    Alarm: "Running:ending [StopContainer CheckContainer]",
  },
  "Preparing:booting": { ...box("Preparing"), Cancel: STOP },
  "Preparing:working": {
    ...answers("Preparing:working"),
    Prepared: "Preparing:ending [StopContainer CheckContainer]",
    ContainerStatus: TOLD,
    Alarm: "Preparing:working [CheckContainer]",
    Cancel: STOP,
  },
  "Preparing:ending": {
    ...answers("Preparing:ending", { RunsDestroyed: "Preparing:ending []" }),
    ContainerStatus: "Moving:updating [UpdateBranch]",
    Alarm: "Preparing:ending [StopContainer CheckContainer]",
  },
  "Publishing:booting": box("Publishing"),
  "Publishing:working": {
    ...answers("Publishing:working"),
    Published: "Publishing:ending [StopContainer CheckContainer]",
    ContainerStatus: TOLD,
    Alarm: "Publishing:working [CheckContainer]",
  },
  "Publishing:ending": {
    ...answers("Publishing:ending", { RunsDestroyed: "Publishing:ending []" }),
    ContainerStatus: "Moving:updating [UpdateBranch]",
    Alarm: "Publishing:ending [StopContainer CheckContainer]",
  },
  "Preparing:conflict": {
    ...answers("Preparing:conflict", { RunsDestroyed: "Preparing:conflict []" }),
    ContainerStatus: "Running:booting [StartContainer]",
    Alarm: "Preparing:conflict [StopContainer CheckContainer]",
    Cancel: STOP,
  },
  "Moving:updating": {
    UpdateSent: "Moving:updating []",
    BranchUpdated: TOLD,
    BranchUpdateFailed: "Moving:waiting []",
    Alarm: "Moving:reading [ReadBranch]",
  },
  "Moving:waiting": {
    BranchUpdated: TOLD,
    BranchUpdateFailed: "Moving:waiting []",
    Alarm: "Moving:reading [ReadBranch]",
  },
  "Moving:reading": {
    BranchUpdated: TOLD,
    BranchUpdateFailed: "Moving:reading []",
    BranchRead: "Moving:updating [UpdateBranch]",
    Alarm: "Moving:reading [ReadBranch]",
  },
  "Moving:confirming": {
    BranchUpdated: TOLD,
    BranchUpdateFailed: "Moving:confirming []",
    BranchRead: TOLD,
    Alarm: "Moving:confirming [ReadBranch]",
  },
  Stopping: {
    ...answers("Stopping", { RunsDestroyed: "Stopping []" }),
    ContainerStatus: TOLD,
    Alarm: STOP,
  },
  // Its tick, by no facts: none in flight, told.
  Settling: { Alarm: TOLD },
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
  Preparing: 1,
  Running: 2,
  Publishing: 3,
  Moving: 4,
  Stopping: 5,
  Settling: 6,
  Notifying: 7,
  Delivered: 8,
  Undeliverable: 8,
};

describe("the runner over interleavings", () => {
  it("one container at a time, never backwards, stopped before told, results true to the world, every path ends", () => {
    const reached = new Map<string, number>();
    const saw = (what: string) => reached.set(what, (reached.get(what) ?? 0) + 1);
    for (let seed = 1; seed <= 1000; seed++) {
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
        branch: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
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
        /** Answers held back, each true to the moment its command was run. */
        answers: [] as Array<R.Event>,
        /** The command being run: an eviction may come before it is struck from what is owed. */
        inFlight: undefined as R.Command | undefined,
        /** GitHub answers nothing, and does nothing, while it is down. */
        githubDown: false,
        /** Updates GitHub has taken and not yet applied: each lands at any later time. */
        /** Executions of updates GitHub took: each lands at any later time, or never. */
        updating: [] as Array<{ c: Extract<R.Command, { _tag: "UpdateBranch" }> }>,
        /** Update numbers executed at least once: one executed again is a replay. */
        executed: new Set<string>(),
        /** Attempts an update of which moved the branch. */
        landed: new Set<number>(),
        /** Attempts told the move failed. */
        moveFailed: new Set<number>(),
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
          if (task === "review" || task === "answer") {
            if (world.outputs.get(a) !== result.output)
              fail(`output ${result.output} not what the container said`);
          } else if (publishMode === "move") {
            // Moved by this attempt's update, or by an earlier attempt's, to the same commit.
            if (world.landed.size === 0)
              fail(`said moved to ${result.output}, and no update landed`);
          } else if (world.created.get(a) !== result.output)
            fail(`output ${result.output} not what was created`);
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
            if (
              !world.prMoved.has(a) &&
              (world.branch === "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0" ||
                world.branch === "new1")
            )
              fail("head moved, but it did not");
            return;
          case "MoveFailed":
            // Never told failed when anything it sent can still move the branch: checked at the end.
            world.moveFailed.add(a);
            if (world.branch === "new1") fail("told the move failed, with the branch moved");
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
          ((out.job?.phase._tag === "Stopping" && before.phase._tag !== "Stopping") ||
            // Cancelled while accepting: no container, told at once.
            (before.phase._tag === "Accepting" && out.job?.phase._tag === "Notifying"))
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
      /** Any answer about a container or the branch may arrive arbitrarily late. */
      const answer = (e: R.Event, honest: boolean) => {
        if (honest || next() >= 0.3) return feed(e);
        world.answers.push(e);
        saw(`${e._tag} held`);
      };
      /** GitHub applies an update it took, and answers: it moved the branch, or refused to. */
      const land = (i: number, honest: boolean, drop = false) => {
        const [x] = world.updating.splice(i, 1);
        if (x === undefined) return;
        const { c } = x;
        if (drop) return saw("update dropped");
        // GitHub refuses when the head is not the expected one, or for reasons of its own.
        const moved = world.branch === c.intent.expectedOld && (honest || next() >= 0.2);
        if (moved) {
          world.branch = c.intent.newSha;
          world.landed.add(c.attempt);
        }
        saw(moved ? "update landed" : "update refused");
        answer(
          {
            _tag: moved ? "BranchUpdated" : "BranchUpdateFailed",
            attempt: c.attempt,
            update: c.update,
          },
          honest,
        );
      };
      const advance = (to: number) => {
        world.now = to;
      };
      const perform = (c: R.Command, honest: boolean, late = false) => {
        world.inFlight = c;
        // The object checks every command before running it: one queued may be stale already. A
        // purge it runs itself, judged by the attempt it names.
        if (c._tag !== "Purge" && !R.current(world.job, c, world.now))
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
            // A liveness check renews the timeout; a check that it stopped carries none.
            if (c.inactivityTimeoutMs !== undefined && c.inactivityTimeoutMs !== R.JOB_CEILING_MS)
              fail("a liveness check with another inactivity timeout");
            const b = boxOf(c.attempt, c.run);
            const status: R.Event = {
              _tag: "ContainerStatus",
              attempt: c.attempt,
              run: c.run,
              check: c.check,
              running: b !== undefined && b.state !== "stopped",
            };
            return answer(status, honest);
          }
          case "UpdateBranch":
            if (!honest && world.githubDown) return saw("GitHub down");
            {
              const id = `${c.attempt}/${c.update}`;
              if (world.executed.has(id)) saw("update replayed");
              world.executed.add(id);
            }
            // As the shell sends it: the send recorded first, a second as much as the first.
            feed(R.sent(c) as R.Event);
            world.updating.push({ c });
            return honest ? land(world.updating.length - 1, true) : undefined;
          case "ReadBranch":
            if (!honest && world.githubDown) return saw("GitHub down");
            return answer(
              { _tag: "BranchRead", attempt: c.attempt, read: c.read, sha: world.branch },
              honest,
            );
          case "Deliver":
            world.told.add(c.attempt);
            return feed(
              honest || next() < 0.6
                ? { _tag: "Ack", attempt: c.attempt }
                : { _tag: "DeliveryFailed", attempt: c.attempt },
            );
          case "Purge":
            // It deletes the record of its attempt only: a later one's would be lost.
            if (world.job !== undefined && world.job.attempt <= c.attempt)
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
          return feed({
            _tag: phase._tag === "Running" ? "SpecFetched" : "PublisherFetched",
            ...at,
          });
        }
        if (phase._tag === "Preparing") {
          const report = pick([
            { _tag: "Clean", created: "new1" } as const,
            { _tag: "Conflict" } as const,
          ]);
          if (report._tag === "Clean") world.created.set(b.attempt, "new1");
          return feed({ _tag: "Prepared", ...at, report });
        }
        if (phase._tag === "Publishing") {
          const report = pick([
            { _tag: "Created", created: "new1" } as const,
            { _tag: "Rejected", reason: "r" } as const,
          ]);
          if (report._tag === "Created") world.created.set(b.attempt, "new1");
          return feed({ _tag: "Published", ...at, report });
        }
        if (phase._tag === "Running") {
          const output = `out${b.run}`;
          world.outputs.set(b.attempt, output);
          return feed({ _tag: "Done", ...at, result: { _tag: "Output", output } });
        }
      };

      // The requester replays the same request, under the same digest.
      const asked = { task, publishMode, agent: next() < 0.5 };
      feed(start(asked, 1));
      for (let step = 0; step < 150; step++) {
        const op = pick([
          ...Array<string>(8).fill("effect"),
          ...Array<string>(3).fill("container"),
          "time",
          "alarm",
          "alarm",
          "evict",
          "cancel",
          "push",
          "die",
          "late",
          "answer",
          "answer",
          "outage",
          "land",
          "reissue",
          "settle",
          "replay",
        ]);
        if (op === "effect" && world.pending.length > 0)
          perform(world.pending.shift() as R.Command, false);
        else if (op === "container") containerSays();
        else if (op === "time") advance(world.now + pick([1_000, 30_000, MIN, 5 * MIN, 30 * MIN]));
        else if (op === "alarm" && world.job !== undefined) {
          advance(R.nextAlarm(world.job, world.now));
          feed({ _tag: "Alarm" });
        } else if (op === "land" && world.updating.length > 0) {
          land(Math.floor(next() * world.updating.length), false);
        } else if (op === "outage") {
          world.githubDown = !world.githubDown;
        } else if (op === "evict") {
          // The object keeps what it owes and runs it again once activated, each only while still
          // current: a reply to a call in flight is all that is lost, and the command in flight
          // may run again, not yet struck.
          const again = world.inFlight !== undefined && next() < 0.5 ? [world.inFlight] : [];
          world.pending = [...again, ...world.pending].filter((c) => c._tag !== "Reply");
          world.inFlight = undefined;
          saw("evict");
        } else if (op === "cancel" && world.job !== undefined) {
          feed({ _tag: "Cancel", digest: "d1" });
        } else if (op === "push" && next() < 0.1) {
          world.branch = "someone";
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
          saw("late answer");
        } else if (op === "reissue" && world.commands.length > 0) {
          perform(pick(world.commands), false, true);
        } else if (op === "settle") {
          for (const b of world.boxes) if (b.state === "stopping") b.state = "stopped";
        } else if (
          op === "replay" &&
          (world.job === undefined || world.job.phase._tag === "Delivered")
        ) {
          feed(start(asked, step + 2));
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
        // Its container fetches its spec while it boots, and reports while it works.
        const state = R.stateOf(world.job);
        if (
          b !== undefined &&
          (b.fetchedAt === undefined ? state.endsWith(":booting") : state.endsWith(":working"))
        ) {
          containerSays();
          continue;
        }
        advance(R.nextAlarm(world.job, world.now));
        feed({ _tag: "Alarm" });
      }
      if (world.job !== undefined) fail(`never ended: ${R.stateOf(world.job)}`);
      // Whatever GitHub took lands now, after every answer and the result, or never: no attempt
      // told failed may have its update land.
      while (world.updating.length > 0) land(0, true, next() < 0.3);
      for (const a of world.moveFailed)
        if (world.landed.has(a)) fail(`${a} told the move failed, and its update landed`);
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
      "start publisher",
      "start jobbox",
      "purged",
      "accepted",
      "evict",
      "late event",
      "late answer",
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
      "result Conflict",
      "result Rejected",
    ]) {
      expect(reached.get(what) ?? 0, what).toBeGreaterThan(0);
    }
  });

  it("a move: told moved only when GitHub moved it, never told failed when it did", () => {
    const reached = new Map<string, number>();
    const saw = (what: string) => reached.set(what, (reached.get(what) ?? 0) + 1);
    const moving = drive(
      {},
      ...accepted,
      ev.fetched,
      ev.done(),
      ev.status(false),
      ev.fetched,
      ev.created,
      ev.status(false),
    );
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed);
      const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
      let job = moving.job as R.Job | undefined;
      let now = moving.now;
      const pending = [...moving.last];
      const held: Array<R.Event> = [];
      let branch = "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0";
      let ours = false;
      let pushed = false;
      let down = false;
      let toldFailed = false;
      /** Executions of updates GitHub took: each lands at any later time, or never. */
      const updating: Array<{ c: Extract<R.Command, { _tag: "UpdateBranch" }> }> = [];
      /** Every update issued: any may be executed again while it is current, as a replay is. */
      const issued: Array<Extract<R.Command, { _tag: "UpdateBranch" }>> = [];
      const log: Array<string> = [];
      const fail = (why: string) => {
        throw new Error(`seed ${seed}: ${why}\n${log.join("\n")}`);
      };
      const feed = (e: R.Event) => {
        const o = R.step(job, e, now);
        log.push(`${now} ${JSON.stringify(e)} -> ${o.job ? R.stateOf(o.job) : "none"}`);
        job = o.job;
        pending.push(...o.effects);
        if (o.effects.some((c) => c._tag === "UpdateBranch") && now >= moving.now + R.MOVE_MS)
          fail("an update tried past the move's deadline");
        if (job?.phase._tag !== "Notifying") return;
        const result = job.phase.result;
        saw(result._tag === "Output" ? "moved" : result.failure);
        if (result._tag === "Output" && !ours) fail("told moved, but our update never landed");
        if (result._tag === "Failure" && result.failure === "MoveFailed") toldFailed = true;
        if (result._tag === "Failure" && result.failure === "HeadMoved" && !pushed)
          fail("told someone moved it, and no one did");
        job = undefined;
      };
      const answer = (e: R.Event) => {
        if (next() < 0.3) held.push(e);
        else feed(e);
      };
      /** GitHub applies an update it took, at any time after, and answers. */
      const land = (i: number, drop = false) => {
        const [x] = updating.splice(i, 1);
        if (x === undefined || drop) return;
        const { c } = x;
        // GitHub refuses when the head is not the expected one, or for reasons of its own.
        const moved = branch === c.intent.expectedOld && next() >= 0.2;
        if (moved) {
          branch = c.intent.newSha;
          ours = true;
        }
        answer({
          _tag: moved ? "BranchUpdated" : "BranchUpdateFailed",
          attempt: c.attempt,
          update: c.update,
        });
      };
      const advance = (to: number) => {
        now = to;
      };
      const run = (c: R.Command) => {
        if (job === undefined || !R.current(job, c, 2) || down) return;
        if (c._tag === "UpdateBranch") {
          if (!issued.includes(c)) issued.push(c);
          else saw("replayed");
          // As the shell sends it: the send recorded first, a second as much as the first.
          feed(R.sent(c) as R.Event);
          updating.push({ c });
        } else if (c._tag === "ReadBranch")
          answer({ _tag: "BranchRead", attempt: c.attempt, read: c.read, sha: branch });
      };
      for (let step = 0; step < 400 && job !== undefined; step++) {
        const op = pick([
          "run",
          "run",
          "run",
          "land",
          "replay",
          "late",
          "alarm",
          "time",
          "outage",
          "push",
        ]);
        if (op === "run" && pending.length > 0) run(pending.shift() as R.Command);
        else if (op === "replay" && issued.length > 0) run(pick(issued));
        else if (op === "land" && updating.length > 0) land(Math.floor(next() * updating.length));
        else if (op === "late" && held.length > 0)
          feed(held.splice(Math.floor(next() * held.length), 1)[0] as R.Event);
        else if (op === "alarm") {
          advance(R.nextAlarm(job, now));
          feed({ _tag: "Alarm" });
        } else if (op === "time") advance(now + pick([1_000, R.TICK_MS, 3 * MIN]));
        else if (op === "outage") down = !down;
        else if (
          op === "push" &&
          next() < 0.2 &&
          branch === "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"
        ) {
          branch = "someone";
          pushed = true;
        }
      }
      // Whatever GitHub took lands now, after the result, or never: a move told failed was never
      // moved by this job.
      while (updating.length > 0) land(0, next() < 0.3);
      if (toldFailed && ours) fail("told the move failed, and its update landed");
    }
    for (const what of ["moved", "MoveFailed", "MoveUnknown", "HeadMoved", "replayed"])
      expect(reached.get(what) ?? 0, what).toBeGreaterThan(0);
  });

  it("a container: told only once no start of it can still bring it up", () => {
    const reached = new Map<string, number>();
    const saw = (what: string) => reached.set(what, (reached.get(what) ?? 0) + 1);
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed);
      const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
      const begun = drive({ task: "review" }, ev.lease, ev.pr());
      let job = begun.job as R.Job | undefined;
      let now = begun.now;
      const pending: Array<R.Command> = begun.last.filter((c) => c._tag !== "Reply");
      const held: Array<R.Event> = [];
      /** Runs of the attempt that are up. */
      const up = new Set<number>();
      /** Executions of starts: each brings its run up, or is refused, at any later time, or never. */
      let starting: Array<Extract<R.Command, { _tag: "StartContainer" }>> = [];
      const issued: Array<Extract<R.Command, { _tag: "StartContainer" }>> = [];
      let told = false;
      const log: Array<string> = [];
      const fail = (why: string) => {
        throw new Error(`seed ${seed}: ${why}\n${log.slice(-40).join("\n")}`);
      };
      const feed = (e: R.Event) => {
        const o = R.step(job, e, now);
        log.push(
          `${now} ${JSON.stringify(e)} -> ${o.job ? R.stateOf(o.job) : "none"} [${tags(o.effects)}]`,
        );
        const was = job?.phase._tag;
        job = o.job;
        pending.push(...o.effects.filter((c) => c._tag !== "Reply"));
        if (job?.phase._tag === "Notifying" && was !== "Notifying") {
          if (up.size > 0) fail("told with a run of the attempt up");
          told = true;
          const result = (job.phase as Extract<R.Phase, { _tag: "Notifying" }>).result;
          saw(`told ${result._tag === "Output" ? "output" : result.failure}`);
        }
      };
      /** An answer comes now, later, or never. */
      const answer = (e: R.Event) => {
        const r = next();
        if (r < 0.6) feed(e);
        else if (r < 0.85) held.push(e);
        else saw("answer lost");
      };
      const run = (c: R.Command) => {
        if (job === undefined || !R.current(job, c, 2)) return;
        if (c._tag === "StartContainer") {
          if (issued.includes(c)) saw("start sent again");
          else issued.push(c);
          // As the shell sends it: the send recorded first, a second as much as the first; then
          // sent only while still the job's.
          feed(R.sent(c) as R.Event);
          if (R.current(job, c, 2)) starting.push(c);
          else saw("recorded, then not sent");
        } else if (c._tag === "StopContainer") up.delete(c.run);
        else if (c._tag === "CheckContainer")
          answer({
            _tag: "ContainerStatus",
            attempt: c.attempt,
            run: c.run,
            check: c.check,
            running: up.has(c.run),
          });
        else if (c._tag === "DestroyRuns") {
          // Every run of the attempt, and any start of them in flight: none comes up after.
          up.clear();
          starting = [];
          saw("destroyed");
          answer({ _tag: "RunsDestroyed", attempt: c.attempt, run: c.run });
        }
      };
      const land = (i: number) => {
        const [c] = starting.splice(i, 1);
        if (c === undefined) return;
        if (next() < 0.7) {
          up.add(c.run);
          if (told) fail("a run came up after the job told");
          answer({ _tag: "ContainerStarted", attempt: c.attempt, run: c.run });
        } else answer({ _tag: "NotStarted", attempt: c.attempt, run: c.run });
      };
      for (let step = 0; step < 300 && job !== undefined && !told; step++) {
        const op = pick([
          "run",
          "run",
          "run",
          "land",
          "replay",
          "late",
          "alarm",
          "time",
          "say",
          "die",
          "cancel",
        ]);
        const p = job.phase;
        if (op === "run" && pending.length > 0) run(pending.shift() as R.Command);
        else if (op === "land" && starting.length > 0) land(Math.floor(next() * starting.length));
        else if (op === "replay" && issued.length > 0) run(pick(issued));
        else if (op === "late" && held.length > 0)
          feed(held.splice(Math.floor(next() * held.length), 1)[0] as R.Event);
        else if (op === "alarm") {
          now = R.nextAlarm(job, now);
          feed({ _tag: "Alarm" });
        } else if (op === "time") now += pick([1_000, R.TICK_MS, 3 * MIN]);
        else if (op === "say" && p._tag === "Running" && up.has(p.run))
          feed(
            p.fetched
              ? {
                  _tag: "Done",
                  attempt: job.attempt,
                  run: p.run,
                  result: { _tag: "Output", output: "o" },
                }
              : { _tag: "SpecFetched", attempt: job.attempt, run: p.run },
          );
        else if (op === "die" && up.size > 0) up.clear();
        else if (op === "cancel") feed({ _tag: "Cancel", digest: job.digest });
      }
      // From here every command runs and every answer comes: the job ends.
      for (let step = 0; step < 600 && job !== undefined && !told; step++) {
        if (pending.length > 0) run(pending.shift() as R.Command);
        else if (held.length > 0) feed(held.shift() as R.Event);
        else {
          now = R.nextAlarm(job, now);
          feed({ _tag: "Alarm" });
        }
      }
      if (!told) fail(`never told: ${job ? R.stateOf(job) : "none"}`);
      // Whatever start is left lands now, after the job told, or never.
      while (starting.length > 0) land(0);
    }
    for (const what of [
      "start sent again",
      "answer lost",
      "destroyed",
      "told Cancelled",
      "told output",
    ])
      expect(reached.get(what) ?? 0, what).toBeGreaterThan(0);
  });
});

describe("a refusal the platform reports after a start, heard during a send", () => {
  const booting = () => drive({}, ...accepted).job as R.Job;
  const sendIn = (j: R.Job, at: number) =>
    R.step(j, { _tag: "StartSent", ...id(j) }, at).job as R.Job;
  const refusal = (j: R.Job): R.Event => ({ _tag: "StartRefused", ...id(j) });
  const started = (j: R.Job, at: number) => R.step(j, { _tag: "ContainerStarted", ...id(j) }, at);

  it("twice during one send: kept once, from the first; the send's start owes one paced start", () => {
    const one = sendIn(booting(), 1);
    const first = R.step(one, refusal(one), 10);
    expect(first).toEqual({
      job: { ...one, phase: { ...one.phase, refusedAt: 10 } },
      effects: [],
    });
    const second = R.step(first.job, refusal(first.job as R.Job), 20);
    expect(second).toEqual({ job: first.job, effects: [] });
    const answered = started(second.job as R.Job, 30);
    expect(answered.effects).toEqual([
      {
        _tag: "StartContainer",
        attempt: one.attempt,
        run: id(one).run,
        container: "jobbox",
        inactivityTimeoutMs: R.JOB_CEILING_MS,
        sent: 1,
        after: 10,
      },
    ]);
    expect((answered.job as R.Job).phase).toMatchObject({ starts: 0, sending: false });
    expect((answered.job as R.Job).phase).not.toHaveProperty("refusedAt", 10);
  });

  it("its send answered after the spec's fetch, a refusal recorded: owes nothing", () => {
    const one = sendIn(booting(), 1);
    const refused = R.step(one, refusal(one), 10);
    expect(refused.effects).toEqual([]);
    const fetched = R.step(refused.job, ev.fetched(refused.job as R.Job), 20);
    expect(fetched.effects).toEqual([]);
    const answered = started(fetched.job as R.Job, 30);
    expect(answered.effects).toEqual([]);
    expect((answered.job as R.Job).phase).toMatchObject({ starts: 0, sending: false });
    expect((answered.job as R.Job).phase).not.toHaveProperty("refusedAt", 10);
  });
});
