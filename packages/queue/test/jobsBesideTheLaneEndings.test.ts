// What a job beside the lane may start, and how it ends: nothing new starts while billing's gate
// holds the workspace, nor for a PR the sync ejected; a time-out stands only for a job still as it
// was read; one PR's branch gone, or its GitHub read failing, holds no other PR's job up; and no
// lane row is written for a trunk that has none.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { GettingReady, Loop, NotPorted, Queue, QueueConfig, Sandbox } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

/** `ci` fails on PR `n`'s head. */
const failing =
  (...ns: Array<number>) =>
  (s: State) => {
    s.required = ["ci"];
    for (const n of ns) {
      s.addPr(n as PrNumber);
      s.checksOn.set(s.head(n as PrNumber), new Map([["ci", "Failed"]]));
    }
  };

const starts = (run: Run) => run.gh.log.filter(([name]) => name === "sandbox.start").length;

/** Billing whose gate answers as `gate.now` says, which a test turns as it goes; it counts nothing. */
const billing = (run: Run) => {
  const gate = { now: "open" as "open" | "held" | "refused" };
  run.billing = {
    gate: () =>
      gate.now === "held"
        ? Effect.succeedSome({ reason: { kind: "no_subscription" }, comment: "Subscribe." })
        : gate.now === "refused"
          ? Effect.fail(new NotPorted({ feature: "billing", where: "a test" }))
          : Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: () => Effect.void,
    jobEnded: () => Effect.void,
    jobRefused: () => Effect.void,
  };
  return gate;
};

/** Whether a job of PR `n` was asked of the sandbox: its id is `<repo>/<trunk>/<n>/<run>/0`. */
const startedFor = (run: Run, n: number) =>
  run.rebase.started.some((id) => id.split("/")[2] === String(n));

describe("billing's gate and the sync's ejections", () => {
  it.effect("an ask waits while the gate holds the workspace, and starts no job", () => {
    const run = Run.new(new Fake(failing(1)));
    const gate = billing(run);
    return Effect.provide(
      Effect.gen(function* () {
        // Asked, with no job run yet.
        yield* run.tick();
        expect(yield* run.prepAsked()).toHaveLength(1);
        gate.now = "held";
        run.jobsBesideTheLane(true);
        yield* run.tick();
        expect(starts(run)).toBe(0);
        // Still an ask: no job was made of it.
        const rows = yield* Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY));
        expect(rows.map((r) => "task" in (r.spec as object))).toEqual([false]);
      }),
      run.layer,
    );
  });

  it.effect("a job not yet taken waits while the gate holds, and is not asked again", () => {
    const run = Run.new(new Fake(failing(1))).jobsBesideTheLane(true);
    run.rebase.notYet = 1;
    const gate = billing(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(starts(run)).toBe(1);
        gate.now = "held";
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(starts(run), "not asked again while gated").toBe(1);
      }),
      run.layer,
    );
  });

  it.effect("a PR the sync ejected has its ask dropped, and no job starts for it", () => {
    const run = Run.new(new Fake(failing(1)));
    const gate = billing(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.prepAsked()).toHaveLength(1);
        gate.now = "refused";
        run.jobsBesideTheLane(true);
        yield* run.tick();
        expect(run.labels(1)).toContain("mergeloop:failed");
        expect(starts(run)).toBe(0);
        expect(yield* run.prepAsked()).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("a PR the sync ejected has its not-yet-taken job dropped, and nothing started", () => {
    const run = Run.new(new Fake(failing(1))).jobsBesideTheLane(true);
    run.rebase.notYet = 1;
    const gate = billing(run);
    return Effect.provide(
      Effect.gen(function* () {
        // Asked of the sandbox, which has yet to take it.
        yield* run.tick();
        expect(starts(run)).toBe(1);
        gate.now = "refused";
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(run.labels(1)).toContain("mergeloop:failed");
        expect(starts(run), "not asked again").toBe(1);
        expect(run.rebase.started).toEqual([]);
        const rows = yield* Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY));
        expect(rows).toEqual([]);
        // Its run, if the sandbox takes it yet, is asked to stop.
        expect(run.rebase.cancelled).toHaveLength(1);
      }),
      run.layer,
    );
  });
});

/** When the tick runs next. */
const wakesAt = Effect.gen(function* () {
  const ws = yield* (yield* QueueStore).wakeups;
  return ws.find((w) => w.key === Loop.TICK)?.at;
});

/** Past a job's deadline: the queue's time-out, or the sandbox's own wait where that is longer. */
const pastTheDeadline = Effect.gen(function* () {
  const timeout = Duration.toMillis((yield* QueueConfig).jobTimeout);
  return Duration.millis(Math.max(timeout, (yield* Sandbox).waitsMs ?? 0) + 60_000);
});

describe("a job beside the lane at its deadline", () => {
  /** PR 1's job, past its deadline, with `meanwhile` done as the time-out's commit reads it. */
  const atItsDeadline = (
    meanwhile: (queue: Queue["Service"], id: string) => Effect.Effect<void>,
  ) => {
    const run = Run.new(new Fake(failing(1))).jobsBesideTheLane(true);
    run.rebase.lost = true;
    let queue: Queue["Service"] | undefined;
    let done = false;
    run.queueStore = (q) => ({
      job: (id) =>
        Effect.gen(function* () {
          const row = yield* q.job(id);
          // As the time-out's commit reads its job: a result, or more time, came meanwhile.
          if (!done && queue !== undefined && Option.exists(row, (r) => r.started)) {
            const due = Option.getOrThrow(row).deadline;
            if ((yield* Effect.clockWith((c) => c.currentTimeMillis)) >= due) {
              done = true;
              yield* meanwhile(queue, id);
            }
          }
          return yield* q.job(id);
        }),
    });
    return { run, setQueue: (q: Queue["Service"]) => (queue = q) };
  };

  it.effect("yields to a result reported meanwhile: the result is taken, not a time-out", () => {
    const { run, setQueue } = atItsDeadline((queue, id) =>
      Effect.orDie(
        queue.jobFinished(id, { kind: "event", event: { kind: "Fixed", head: "pr-1-v0-f1" } }),
      ),
    );
    return Effect.provide(
      Effect.gen(function* () {
        setQueue(yield* Queue);
        yield* run.tick();
        yield* TestClock.adjust(yield* pastTheDeadline);
        yield* run.tick();
        // Found as it was to time out: the tick reads it again at once.
        expect(yield* wakesAt).toBe(yield* Effect.clockWith((c) => c.currentTimeMillis));
        yield* run.tick();
        expect(yield* run.messages(1 as never, "prep-left")).toEqual([]);
        expect(yield* run.messages(1 as never, "published")).toContain("pr-1-v0-f1");
        expect(run.rebase.cancelled).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("yields to more time given meanwhile: the job is not stopped", () => {
    const { run, setQueue } = atItsDeadline((queue, id) =>
      Effect.flatMap(
        Effect.clockWith((c) => c.currentTimeMillis),
        (now) => Effect.orDie(queue.jobExtended(id, now + 60 * 60_000)),
      ),
    );
    return Effect.provide(
      Effect.gen(function* () {
        setQueue(yield* Queue);
        yield* run.tick();
        yield* TestClock.adjust(yield* pastTheDeadline);
        yield* run.tick();
        // Found as it was to time out: the tick reads it again at once.
        expect(yield* wakesAt).toBe(yield* Effect.clockWith((c) => c.currentTimeMillis));
        expect(run.rebase.cancelled).toEqual([]);
        expect(yield* run.messages(1 as never, "prep-left")).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("one PR's trouble beside the lane", () => {
  it.effect("a branch gone drops that PR's ask, and the next PR's job starts", () => {
    const run = Run.new(new Fake(failing(1, 2)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.prepAsked()).map(([n]) => n)).toEqual([1, 2]);
        run.gh.state.branches.delete(run.gh.state.pr(1 as PrNumber).headRefName);
        run.jobsBesideTheLane(true);
        yield* run.tick();
        expect(startedFor(run, 2)).toBe(true);
        // PR 1's ask is gone with its branch.
        const rows = yield* Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY));
        expect(rows.some((r) => r.pr === 1)).toBe(false);
      }),
      run.layer,
    );
  });

  it.effect("a GitHub error on one PR's ask leaves that PR to the lane, at once, alone", () => {
    const run = Run.new(new Fake(failing(1, 2)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        run.jobsBesideTheLane(true);
        // PR 1's read of its failures fails, every time.
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (name === "checkFailures" && args[1] === run.gh.state.head(1 as PrNumber))
              run.gh.state.failingAlways = ["checkFailures"];
            else run.gh.state.failingAlways = [];
          });
        yield* run.tick();
        expect(startedFor(run, 2)).toBe(true);
        expect(startedFor(run, 1)).toBe(false);
        expect(yield* run.messages(1 as never, "prep-left")).toContain(
          "checkFailures: 500 Internal Server Error",
        );
        // Left to the lane: the tick goes on with it at once.
        expect(yield* wakesAt).toBe(yield* Effect.clockWith((c) => c.currentTimeMillis));
        const q = yield* QueueStore;
        expect((yield* q.jobsUnder(GettingReady.PREP_KEY)).some((r) => r.pr === 1)).toBe(false);
        expect((yield* q.prepMarks).find((m) => m.pr === 1 && m.kind === "left")?.head).toBe(
          run.gh.state.head(1 as PrNumber),
        );
      }),
      run.layer,
    );
  });

  it.effect(
    "a GitHub error on a PR's ask leaves it to the lane, and the tick goes on at once",
    () => {
      const run = Run.new(new Fake(failing(1)));
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          run.jobsBesideTheLane(true);
          run.gh.state.failingAlways = ["checkFailures"];
          yield* run.tick();
          expect(yield* run.messages(1 as never, "prep-left")).toHaveLength(1);
          expect(yield* wakesAt).toBe(yield* Effect.clockWith((c) => c.currentTimeMillis));
        }),
        run.layer,
      );
    },
  );

  it.effect("GitHub not finding what a PR's ask reads leaves it to the lane, saying what", () => {
    const run = Run.new(new Fake(failing(1)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        run.jobsBesideTheLane(true);
        run.gh.state.notFoundNext = ["checkFailures"];
        yield* run.tick();
        expect(starts(run)).toBe(0);
        expect(yield* run.messages(1 as never, "prep-left")).toEqual([
          "repo, at checkFailures: not found",
        ]);
      }),
      run.layer,
    );
  });

  it.effect("GitHub's rate limit on one PR's ask stops the pass, and leaves no PR", () => {
    const run = Run.new(new Fake(failing(1, 2)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        run.jobsBesideTheLane(true);
        const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
        // Met on PR 1's read of its failures beside the lane, and on every call after it.
        let read = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (name === "checkFailures" && args[1] === run.gh.state.head(1 as PrNumber)) {
              read = true;
              run.gh.state.rateLimitNext = Option.some(["checkFailures", now + 10 * 60_000]);
            }
          });
        yield* Effect.result(run.tick());
        expect(read).toBe(true);
        expect(startedFor(run, 2)).toBe(false);
        expect(yield* run.messages(1 as never, "prep-left")).toEqual([]);
        expect((yield* run.prepAsked()).map(([n]) => n)).toEqual([1, 2]);
        // The tick waits for the limit to lift, as for every trunk.
        expect(yield* wakesAt).toBe(now + 10 * 60_000);
      }),
      run.layer,
    );
  });

  // An ask on more layers than its unit now has: the stack was reshaped since, its job is not made.
  it.effect("an ask on more layers than its unit has starts no job", () => {
    const run = Run.new(new Fake(failing(1))).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const head = run.gh.state.head(1 as PrNumber);
        yield* seed(
          q.addJob({
            id: "asked-on-two",
            trunk: GettingReady.PREP_KEY,
            pr: 1,
            spec: {
              asked: {
                trunk: "main",
                hold: { kind: "prep_fixing" },
                work: { kind: "fix", layer: 0, failed: ["ci"] },
                stacked: false,
                layers: [1, 2],
                heads: [head, "pr-gone-v0"],
              },
            },
            startedAt: 0,
            deadline: Number.MAX_SAFE_INTEGER,
          }),
        );
        yield* run.tick();
        expect(run.rebase.started.filter((id) => id.endsWith("/1/0"))).toEqual([]);
        expect((yield* q.jobsUnder(GettingReady.PREP_KEY)).map((r) => r.id)).not.toContain(
          "asked-on-two",
        );
      }),
      run.layer,
    );
  });
});

/** A fix of PR 1 beside the lane, asked on `trunk`, that gave up: its result not yet taken. */
const gaveUp = (run: Run, trunk: string) =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    const head = run.gh.state.head(1 as PrNumber);
    const id = `gave-up-on-${trunk}`;
    yield* seed(
      Effect.gen(function* () {
        yield* q.addJob({
          id,
          trunk: GettingReady.PREP_KEY,
          pr: 1,
          spec: {
            id,
            task: "fix",
            number: 1,
            layers: [{ number: 1, headRefName: "pr-1", headRefOid: head }],
            asked: {
              trunk,
              hold: { kind: "prep_fixing" },
              work: { kind: "fix", layer: 0, failed: ["ci"] },
              heads: [head],
            },
          },
          startedAt: 0,
          deadline: Number.MAX_SAFE_INTEGER,
        });
        yield* q.jobStarted(id);
        yield* q.finishJob(id, { kind: "event", event: { kind: "FixGaveUp", reason: "flaky" } }, 0);
      }),
    );
  });

const laneTrunks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ trunk: string }>`SELECT trunk FROM lanes`).map((l) => l.trunk);
});

describe("a give-up beside the lane", () => {
  // Its PR's trunk has no lane any more: the give-up is not written into one made for it.
  it.effect("on a trunk with no lane writes no lane row", () => {
    const run = Run.new(new Fake(failing(1))).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* gaveUp(run, "gone");
        yield* run.tick();
        expect(yield* laneTrunks).not.toContain("gone");
      }),
      run.layer,
    );
  });

  // Its trunk was visited, its lane emptied and dropped by that trunk's own step, before the
  // give-up is taken there: none is written back.
  it.effect("on a trunk visited and emptied this tick writes no lane row", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        failing(1)(s);
        s.retarget(1 as PrNumber, "release");
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* laneTrunks).toContain("release");
        yield* gaveUp(run, "release");
        run.gh.state.pr(1 as PrNumber).labels = [];
        yield* run.unlabeled(1 as PrNumber);
        run.jobsBesideTheLane(true);
        yield* run.tick();
        expect(yield* laneTrunks).not.toContain("release");
      }),
      run.layer,
    );
  });

  // GitHub's limit met on an ask before it: the pass stops there, and the next one takes it.
  it.effect(
    "on a trunk with no lane, after a pass GitHub's limit broke, writes no lane row",
    () => {
      const run = Run.new(new Fake(failing(1, 2)));
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          yield* gaveUp(run, "gone");
          const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
          run.gh.state.rateLimitNext = Option.some(["checkFailures", now + 10 * 60_000]);
          run.jobsBesideTheLane(true);
          yield* Effect.result(run.tick());
          const q = yield* QueueStore;
          const pending = (id: string) =>
            Effect.map(q.jobsUnder(GettingReady.PREP_KEY), (rows) => rows.some((r) => r.id === id));
          expect(yield* pending("gave-up-on-gone"), "not taken while limited").toBe(true);
          expect(yield* laneTrunks).not.toContain("gone");
          yield* TestClock.adjust(Duration.minutes(11));
          yield* run.tick();
          expect(yield* pending("gave-up-on-gone")).toBe(false);
          expect(yield* laneTrunks).not.toContain("gone");
        }),
        run.layer,
      );
    },
  );
});

describe("a job beside the lane whose start fails", () => {
  // What it may have begun, as a stack's run's first layer, is asked to stop at once.
  it.effect("is asked to stop as it ends", () => {
    const run = Run.new(new Fake(failing(1))).jobsBesideTheLane(true);
    run.rebase.refuse = "notPorted";
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.cancelled).toHaveLength(1);
      }),
      run.layer,
    );
  });
});

describe("what a job beside the lane is of", () => {
  // The read of the PRs may lag the branches the ask was made on: the job is of the branches.
  it.effect("judges the heads it was asked on, not a lagging read's", () => {
    const run = Run.new(new Fake(failing(1)));
    const judged: Array<ReadonlyArray<string>> = [];
    run.rebase.custom = (job) => {
      if (job.task !== "fix") return { result: run.rebase.rebase(job, "leave") };
      judged.push([job.head, ...job.layers.map((l) => l.headRefOid)]);
      return { result: run.rebase.fix(job, job.layer, job.head) };
    };
    return Effect.provide(
      Effect.gen(function* () {
        const s = run.gh.state;
        // PR 1 as a read will show it later, before its push.
        s.freeze(1 as PrNumber, 1);
        const before = s.frozen.get(1 as PrNumber);
        s.frozen.delete(1 as PrNumber);
        s.push(1 as PrNumber, "pr-1-v1");
        s.checksOn.set("pr-1-v1", new Map([["ci", "Failed"]]));
        yield* run.tick();
        expect((yield* run.prepAsked()).map(([n]) => n)).toEqual([1]);
        if (before !== undefined) s.frozen.set(1 as PrNumber, [before[0], 1, "both"]);
        run.jobsBesideTheLane(true);
        yield* run.tick();
        expect(judged).toEqual([["pr-1-v1", "pr-1-v1"]]);
      }),
      run.layer,
    );
  });
});

describe("what a job beside the lane leaves", () => {
  // Its result names the heads its run read, which are not the job's: they are what it is of.
  it.effect("is kept on the heads its result names", () => {
    const run = Run.new(new Fake(failing(1))).jobsBesideTheLane(true);
    run.rebase.custom = () => ({
      result: {
        kind: "event",
        event: { kind: "FixGaveUp", reason: "a flaky test", heads: ["pr-1-read"] },
      },
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        yield* run.tick();
        const marks = yield* Effect.flatMap(QueueStore, (q) => q.prepMarks);
        expect(marks.find((m) => m.pr === 1 && m.kind === "left")?.head).toBe("pr-1-read");
        // The lane keeps the give-up on those heads, with the checks it was asked to fix.
        const lane = yield* Effect.flatMap(RepoStore, (r) => r.loadLane("main"));
        expect(Lane.gaveUp(lane, 1 as PrNumber)).toEqual(
          Option.some({ heads: ["pr-1-read"], layer: 0, failed: ["ci"] }),
        );
      }),
      run.layer,
    );
  });

  // So does an error a stack's run reports: of the heads it read as it began.
  it.effect("is kept on the heads its error names", () => {
    const run = Run.new(new Fake(failing(1))).jobsBesideTheLane(true);
    run.rebase.custom = () => ({
      result: {
        kind: "error",
        reason: "publishing failed",
        agentUnavailable: null,
        heads: ["pr-1-read"],
      },
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        yield* run.tick();
        const marks = yield* Effect.flatMap(QueueStore, (q) => q.prepMarks);
        expect(marks.find((m) => m.pr === 1 && m.kind === "left")?.head).toBe("pr-1-read");
      }),
      run.layer,
    );
  });
});
