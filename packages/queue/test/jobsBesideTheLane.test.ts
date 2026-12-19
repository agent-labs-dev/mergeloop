// The jobs beside the lane, past what the Rust's own tests hold: they run in the job runner, not
// in the queue's process, so a job may outlast its deadline, a start may not be taken yet, and a
// result comes back as a report the next tick takes.
import { describe, expect, it } from "@effect/vitest";
import { GettingReady, Loop, QueueConfig } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

/** `ci` fails on the PR's head. */
const failing = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.checksOn.set(s.head(1 as never), new Map([["ci", "Failed"]]));
};

describe("a job beside the lane", () => {
  it.effect("past its deadline is stopped, and leaves the PR to the lane, saying why", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    run.rebase.lost = true;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(1);
        const timeout = (yield* QueueConfig).jobTimeout;
        yield* TestClock.adjust(Duration.sum(timeout, Duration.minutes(1)));
        yield* run.tick();
        expect(yield* run.messages(1 as never, "prep-left")).toEqual(["the job timed out"]);
        expect(run.rebase.cancelled).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("its sandbox has yet to take is asked again by its id, and runs once", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    run.rebase.notYet = 1;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes).toEqual([]);
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(1);
        expect(yield* run.kinds(1 as never)).not.toContain("prep-left");
        expect(new Set(run.rebase.started).size).toBe(run.rebase.started.length);
      }),
      run.layer,
    );
  });

  it.effect("that reports wakes the tick at once, to take it", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        // The tick starts the job, and ends; its result comes as the tick ends.
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(1);
        const now = yield* Clock.currentTimeMillis;
        const tick = (yield* (yield* QueueStore).wakeups).find((w) => w.key === Loop.TICK);
        expect(tick?.at).toBe(now);
      }),
      run.layer,
    );
  });

  it.effect("answered at its start is taken at once, and the tick goes on at once", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    run.rebase.atOnce = true;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.messages(1 as never, "published")).toEqual(["pr-1-v0-f1"]);
        const now = yield* Clock.currentTimeMillis;
        const tick = (yield* (yield* QueueStore).wakeups).find((w) => w.key === Loop.TICK);
        expect(tick?.at).toBe(now);
      }),
      run.layer,
    );
  });

  it.effect("reads the fix budget again as it starts: one spent since the ask leaves none", () => {
    const run = Run.new(new Fake(failing));
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.prepAsked()).toHaveLength(1);
        run.gh.state.fixesUsed.set(1 as never, 3);
        run.jobsBesideTheLane(true);
        yield* run.tick();
        expect(run.rebase.fixes).toEqual([]);
        expect(yield* run.messages(1 as never, "prep-left")).toEqual(["no fixes left"]);
        // Left to the lane: the tick goes on with it at once.
        const now = yield* Clock.currentTimeMillis;
        const tick = (yield* (yield* QueueStore).wakeups).find((w) => w.key === Loop.TICK);
        expect(tick?.at).toBe(now);
      }),
      run.layer,
    );
  });

  it.effect("fixes the bottom layer onto the trunk's head, and says what it published", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    const bases: Array<string> = [];
    run.rebase.custom = (job) => {
      if (job.task !== "fix") return { result: run.rebase.rebase(job, "leave") };
      bases.push(job.base);
      return { result: run.rebase.fix(job, job.layer, job.head) };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(bases).toEqual([run.gh.state.trunkOf("main")]);
        yield* run.tick();
        expect(yield* run.messages(1 as never, "published")).toContain("pr-1-v0-f1");
      }),
      run.layer,
    );
  });

  for (const [how, leave] of [
    [
      "unlabeled",
      (s: State) => {
        s.pr(1).labels = [];
      },
    ],
    [
      "closed",
      (s: State) => {
        s.pr(1).state = "CLOSED";
      },
    ],
  ] as const)
    it.effect(
      `whose PR leaves the queue as it runs is asked to stop, and nothing is said of it: ${how}`,
      () => {
        const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
        // A run that has not reported yet as its PR leaves.
        run.rebase.lost = true;
        return Effect.provide(
          Effect.gen(function* () {
            yield* run.tick();
            expect(run.rebase.fixes).toHaveLength(1);
            leave(run.gh.state);
            yield* run.tick();
            expect(run.rebase.cancelled).toHaveLength(1);
            const kinds = yield* run.kinds(1 as never);
            expect(kinds).not.toContain("published");
            expect(kinds, "nothing for the lane").not.toContain("prep-left");
            expect(yield* run.prepAsked()).toEqual([]);
          }),
          run.layer,
        );
      },
    );
});

// One give-up, kept where the lane keeps its own: a fix beside the lane the agent gave up on, or
// whose title it changed, leaves those heads to the lane's re-check, never to a second fix. Unlike
// the Rust, on purpose: its getting ready left the PR to the lane, which asked for a fix again.
describe("a fix beside the lane the agent gives up on", () => {
  for (const how of ["gave up", "retitled"] as const)
    it.effect(
      `earns no second fix in the lane on that head, differing from the Rust on purpose: ${how}`,
      () => {
        const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
        if (how === "gave up") run.rebase.fixGivesUp = "the agent gave up: a flaky test";
        else run.rebase.fixRetitles = true;
        // Its head sits on the trunk: the lane's rebase leaves it as it is.
        run.rebase.rebasesOnce = true;
        run.rebase.rebasedAlready();
        return Effect.provide(
          Effect.gen(function* () {
            for (let i = 0; i < 6; i++) yield* run.tick();
            expect(run.rebase.fixes, "the fix beside the lane, and no other").toHaveLength(1);
            expect(yield* run.kinds(1)).toContain("rechecking");
          }),
          run.layer,
        );
      },
    );
});

// A row asked on a trunk the tick no longer visits, as a branch whose lane drained, is ended by the
// default branch's step: no row stays for ever, nor holds its PR.
describe("a job asked on a trunk the tick no longer visits", () => {
  it.effect("is ended, and lets go of its PR", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        yield* seed(
          q.addJob({
            id: "asked-on-gone",
            trunk: GettingReady.PREP_KEY,
            pr: 7,
            spec: {
              asked: {
                trunk: "gone",
                hold: { kind: "prep_fixing" },
                work: { kind: "rebase" },
                heads: ["pr-7-v0"],
              },
            },
            startedAt: 0,
            deadline: Number.MAX_SAFE_INTEGER,
          }),
        );
        yield* run.tick();
        expect((yield* q.jobsUnder(GettingReady.PREP_KEY)).map((r) => r.id)).not.toContain(
          "asked-on-gone",
        );
      }),
      run.layer,
    );
  });

  // Its PR now queued into the default branch: the ask was for another trunk, and no job runs of it.
  it.effect("runs no job for a PR now queued elsewhere", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        yield* seed(
          q.addJob({
            id: "asked-on-gone",
            trunk: GettingReady.PREP_KEY,
            pr: 1,
            spec: {
              asked: {
                trunk: "gone",
                hold: { kind: "prep_fixing" },
                work: { kind: "fix", layer: 0, failed: ["ci"] },
                heads: [run.gh.state.head(1 as never)],
              },
            },
            startedAt: 0,
            deadline: Number.MAX_SAFE_INTEGER,
          }),
        );
        yield* run.tick();
        expect(run.rebase.fixes).toEqual([]);
        expect((yield* q.jobsUnder(GettingReady.PREP_KEY)).map((r) => r.id)).not.toContain(
          "asked-on-gone",
        );
      }),
      run.layer,
    );
  });

  // Its job already runs, for that trunk: it is asked to stop, whatever trunk its PR is queued into.
  it.effect("that runs is asked to stop", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const head = run.gh.state.head(1 as never);
        yield* seed(
          Effect.gen(function* () {
            yield* q.addJob({
              id: "running-on-gone",
              trunk: GettingReady.PREP_KEY,
              pr: 1,
              spec: {
                id: "running-on-gone",
                task: "rebase",
                number: 1,
                layers: [{ number: 1, headRefName: "pr-1", headRefOid: head }],
                asked: {
                  trunk: "gone",
                  hold: { kind: "prep_rebasing" },
                  work: { kind: "rebase" },
                  heads: [head],
                },
              },
              startedAt: 0,
              deadline: Number.MAX_SAFE_INTEGER,
            });
            yield* q.jobStarted("running-on-gone");
          }),
        );
        yield* run.tick();
        expect(run.rebase.cancelled).toContain("running-on-gone");
      }),
      run.layer,
    );
  });
});
