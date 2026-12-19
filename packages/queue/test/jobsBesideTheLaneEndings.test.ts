// What a job beside the lane may start, and how it ends: nothing new starts while billing's gate
// holds the workspace, nor for a PR the sync ejected; a time-out stands only for a job still as it
// was read; one PR's branch gone, or its GitHub read failing, holds no other PR's job up; and no
// lane row is written for a trunk that has none.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady, NotPorted, Queue, QueueConfig } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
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
        const timeout = (yield* QueueConfig).jobTimeout;
        yield* TestClock.adjust(Duration.sum(timeout, Duration.minutes(1)));
        yield* run.tick();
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
        const timeout = (yield* QueueConfig).jobTimeout;
        yield* TestClock.adjust(Duration.sum(timeout, Duration.minutes(1)));
        yield* run.tick();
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

  it.effect("a GitHub read failing for one PR costs it its turn alone", () => {
    const run = Run.new(new Fake(failing(1, 2)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        run.jobsBesideTheLane(true);
        // The first fix's read of its failures fails, once.
        run.gh.state.failNext.push("checkFailures");
        yield* run.tick();
        expect(startedFor(run, 2)).toBe(true);
        expect(startedFor(run, 1)).toBe(false);
        // Asked again later, it runs.
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(startedFor(run, 1)).toBe(true);
      }),
      run.layer,
    );
  });
});

describe("a give-up beside the lane", () => {
  // Its PR's trunk has no lane any more: the give-up is not written into one made for it.
  it.effect("on a trunk with no lane writes no lane row", () => {
    const run = Run.new(new Fake(failing(1))).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const head = run.gh.state.head(1 as PrNumber);
        yield* seed(
          Effect.gen(function* () {
            yield* q.addJob({
              id: "gave-up-on-gone",
              trunk: GettingReady.PREP_KEY,
              pr: 1,
              spec: {
                id: "gave-up-on-gone",
                task: "fix",
                number: 1,
                layers: [{ number: 1, headRefName: "pr-1", headRefOid: head }],
                asked: {
                  trunk: "gone",
                  hold: { kind: "prep_fixing" },
                  work: { kind: "fix", layer: 0, failed: ["ci"] },
                  heads: [head],
                },
              },
              startedAt: 0,
              deadline: Number.MAX_SAFE_INTEGER,
            });
            yield* q.jobStarted("gave-up-on-gone");
            yield* q.finishJob(
              "gave-up-on-gone",
              { kind: "event", event: { kind: "FixGaveUp", reason: "flaky" } },
              0,
            );
          }),
        );
        yield* run.tick();
        const rows = yield* (yield* SqlClient.SqlClient)<{
          trunk: string;
        }>`SELECT trunk FROM lanes`;
        expect(rows.map((l) => l.trunk)).not.toContain("gone");
      }),
      run.layer,
    );
  });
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
      }),
      run.layer,
    );
  });
});
