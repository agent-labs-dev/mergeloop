// A unit one of whose PRs another lane holds keeps its entry, held, until that lane lets the PR
// go: it is never dequeued nor queued again, so billing is told of it once. Anything that ends the
// entry meanwhile (a person's retarget, the label off, an ejection) ends it as it would any entry,
// and the unit queued again is a new enqueue, counted once. A unit the read leaves for a tick keeps
// its entry as it is, held or not.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue, type QueuedKey } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

/**
 * Stack 10 of PRs 1 and 2 on `release`, and stack 20 of PR 3 on `main`, all labelled, checks
 * passing; release's first rebase takes 15 minutes, main's 2. Billing's enqueue keys, as told.
 */
const twoLanes = (more?: (s: State) => void) => {
  const run = Run.onTheLane(
    new Fake((s) => {
      s.config = Option.some("version: 1\nbranches: [release]\n");
      s.addBranch("release");
      s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      s.pr(1).baseRefName = "release";
      s.pr(1).stack = Option.some({ number: pr(10), baseRefName: "release" });
      s.pr(2).stack = Option.some({ number: pr(10), baseRefName: "release" });
      s.addStack(pr(20), [pr(3)], [pr(3)]);
      s.required = ["ci"];
      s.checks.set("ci", "Passed");
      more?.(s);
    }),
  );
  const told: Array<{ readonly authors: ReadonlyArray<string>; readonly key: QueuedKey }> = [];
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: (_, authors, key) => Effect.sync(() => void told.push({ authors, key })),
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  const held = new Set<string>();
  run.rebase.custom = (job) => {
    if (!held.has(job.trunk)) {
      held.add(job.trunk);
      const after = Duration.minutes(job.trunk === "release" ? 15 : 2);
      return { after, result: run.rebase.rebase(job, "resolve") };
    }
    return { result: run.rebase.rebase(job, "resolve") };
  };
  /** PR 1 taken off stack 10 on release, and put under PR 3 in stack 20 on main. */
  const joinMain = () => {
    const s = run.gh.state;
    s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
    s.pr(1).baseRefName = "main";
    s.stacks.set(pr(10), [pr(2)]);
    s.stacks.set(pr(20), [pr(1), pr(3)]);
    s.pr(3).baseRefName = s.pr(1).headRefName;
  };
  /** Each enqueue key told for `n`, each time told. */
  const keysOf = (n: number) => told.filter((t) => t.key.pr === n).map((t) => t.key.enqueue);
  const kindsOf = (n: number) => run.kinds(pr(n));
  /** Ticks a minute apart, at most `n`, until `done`. */
  const ticks = (n: number, done: () => boolean) =>
    Effect.gen(function* () {
      for (let i = 0; i < n && !done(); i++) {
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
      }
    });
  /** Both lanes' first rebases running, then PR 1 into stack 20, and main's entry held for it. */
  const heldOnMain = () =>
    Effect.gen(function* () {
      yield* run.webhook();
      yield* run.alarms(Effect.sync(() => held.size === 2));
      joinMain();
      for (let i = 0; i < 5 && !(yield* kindsOf(3)).includes("held"); i++) {
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
      }
      expect(yield* kindsOf(3)).toContain("held");
    });
  return { run, told, heldOnMain, keysOf, kindsOf, ticks };
};

describe("billing of a unit another lane holds a PR of", () => {
  it.effect("held in its place, and taken in once that lane lets go, is one enqueue", () => {
    const { run, heldOnMain, keysOf, kindsOf, ticks } = twoLanes();
    return Effect.provide(
      Effect.gen(function* () {
        yield* heldOnMain();
        yield* ticks(20, () => run.merged().includes(3));
        expect([...run.merged()].sort()).toEqual([1, 2, 3]);
        expect((yield* kindsOf(3)).filter((k) => k === "dequeued")).toEqual([]);
        expect(keysOf(20)).toEqual(["enqueue 1"]);
        // The stack PR 1 left, told once too: it goes on as it ran.
        expect(keysOf(10)).toEqual(["enqueue 1"]);
      }),
      run.layer,
    );
  });

  it.effect("retargeted by a person while held is a new enqueue, counted once", () => {
    const { run, heldOnMain, keysOf, ticks } = twoLanes();
    return Effect.provide(
      Effect.gen(function* () {
        yield* heldOnMain();
        const s = run.gh.state;
        s.pr(1).baseRefName = "release";
        s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "release" });
        s.pr(3).stack = Option.some({ number: pr(20), baseRefName: "release" });
        yield* ticks(30, () => run.merged().includes(3));
        expect(run.merged()).toContain(3);
        expect(keysOf(20)).toEqual(["enqueue 1", "enqueue 2"]);
      }),
      run.layer,
    );
  });

  it.effect(
    "retargeted by a person to a third trunk while held is a new enqueue, counted once",
    () => {
      const { run, heldOnMain, keysOf, ticks } = twoLanes((s) => {
        s.config = Option.some("version: 1\nbranches: [release, next]\n");
        s.addBranch("next");
      });
      return Effect.provide(
        Effect.gen(function* () {
          yield* heldOnMain();
          // PR 1 back onto stack 10, and stack 20 alone onto `next`.
          const s = run.gh.state;
          s.pr(1).stack = Option.some({ number: pr(10), baseRefName: "release" });
          s.pr(1).baseRefName = "release";
          s.stacks.set(pr(10), [pr(1), pr(2)]);
          s.stacks.set(pr(20), [pr(3)]);
          s.pr(3).baseRefName = "next";
          s.pr(3).stack = Option.some({ number: pr(20), baseRefName: "next" });
          yield* ticks(30, () => run.merged().includes(3));
          expect(run.merged()).toContain(3);
          expect(keysOf(20)).toEqual(["enqueue 1", "enqueue 2"]);
        }),
        run.layer,
      );
    },
  );

  it.effect("unlabelled while held, and labelled again, is a new enqueue", () => {
    const { run, heldOnMain, keysOf, kindsOf, ticks } = twoLanes();
    return Effect.provide(
      Effect.gen(function* () {
        yield* heldOnMain();
        // The label off PR 3 alone: release's stack 10, which no longer lists PR 1, goes on with
        // PR 2, PR 1's label left on; once release lets PR 1 go, stack 20 leaves, PR 1 with it.
        const s = run.gh.state;
        s.pr(3).labels = [];
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(s.pr(1).labels).toContain(TRIGGER);
        expect(yield* kindsOf(3)).not.toContain("dequeued");
        yield* ticks(30, () => run.merged().includes(2));
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* kindsOf(3)).toContain("dequeued");
        expect(s.pr(1).labels).not.toContain(TRIGGER);
        s.pr(3).labels = [TRIGGER];
        s.pr(1).labels = [TRIGGER];
        yield* ticks(30, () => run.merged().includes(3));
        expect([...run.merged()].sort()).toEqual([1, 2, 3]);
        expect(yield* kindsOf(2)).not.toContain("cancelled");
        expect(keysOf(20)).toEqual(["enqueue 1", "enqueue 2"]);
        expect(keysOf(10)).toEqual(["enqueue 1"]);
      }),
      run.layer,
    );
  });

  it.effect("left for a tick as its stack's labels fail to write, stays one enqueue", () => {
    const { run, heldOnMain, keysOf, ticks } = twoLanes();
    return Effect.provide(
      Effect.gen(function* () {
        yield* heldOnMain();
        // PR 4, unlabelled, joins stack 20; GitHub fails its label once.
        const s = run.gh.state;
        s.addPr(pr(4));
        s.pr(4).labels = [];
        s.pr(4).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(4).baseRefName = s.pr(3).headRefName;
        s.stacks.set(pr(20), [pr(1), pr(3), pr(4)]);
        s.failNext.push("addLabel");
        yield* ticks(30, () => run.merged().includes(4));
        expect(run.merged()).toContain(4);
        expect(keysOf(20)).toEqual(["enqueue 1"]);
      }),
      run.layer,
    );
  });

  it.effect("left for a tick as its stack's listing lags a merge, stays one enqueue", () => {
    const { run, keysOf, ticks } = twoLanes((s) => {
      // Stack 20 waits as a draft; release's merge waits for GitHub.
      s.pr(3).isDraft = true;
      s.mergePending = 100;
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => run.gh.log.some(([n]) => n === "mergeStatus")));
        const s = run.gh.state;
        s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(1).baseRefName = "main";
        s.stacks.set(pr(20), [pr(1), pr(3)]);
        s.pr(3).baseRefName = s.pr(1).headRefName;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        // The wait for release outranks the draft, which it keeps to tell of.
        expect(yield* run.lane()).toContainEqual([
          20,
          'Held(OtherQueue { trunk: "release", number: 1, over: Layer { number: 3, hold: Draft } })',
        ]);
        // Release merges PRs 1 and 2 while stack 20's listing still shows PR 1 in it.
        s.staleStacks.set(pr(20), [[pr(1), pr(3)], 1]);
        s.mergePending = 0;
        yield* TestClock.adjust(Duration.seconds(15));
        yield* run.tick();
        expect(run.merged()).toContain(1);
        s.staleStacks.delete(pr(20));
        s.stacks.set(pr(20), [pr(3)]);
        s.pr(3).baseRefName = "main";
        s.pr(3).isDraft = false;
        yield* ticks(10, () => run.merged().includes(3));
        expect(run.merged()).toContain(3);
        expect(keysOf(20)).toEqual(["enqueue 1"]);
      }),
      run.layer,
    );
  });

  it.effect("ejected while held, and labelled again, is a new enqueue", () => {
    const { run, heldOnMain, keysOf, kindsOf, ticks } = twoLanes();
    return Effect.provide(
      Effect.gen(function* () {
        yield* heldOnMain();
        // A fork's PR joins stack 20: once release lets PR 1 go, the stack is ejected.
        const s = run.gh.state;
        s.addPr(pr(4));
        s.pr(4).isCrossRepository = true;
        s.pr(4).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(4).baseRefName = s.pr(3).headRefName;
        s.stacks.set(pr(20), [pr(1), pr(3), pr(4)]);
        for (let i = 0; i < 30 && !(yield* kindsOf(3)).includes("ejected"); i++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
        }
        expect(yield* kindsOf(3)).toContain("ejected");
        // A maintainer takes the fork's PR out, and labels the stack again.
        s.pr(4).stack = Option.none();
        s.pr(4).labels = [];
        s.stacks.set(pr(20), [pr(1), pr(3)]);
        s.pr(1).labels = [TRIGGER];
        s.pr(3).labels = [TRIGGER];
        yield* run.webhook();
        yield* ticks(10, () => run.merged().includes(3));
        expect(run.merged()).toContain(3);
        expect(keysOf(20)).toEqual(["enqueue 1", "enqueue 2"]);
      }),
      run.layer,
    );
  });
  it.effect("a layer joining a queued stack adds no seat for its author, as the Rust's", () => {
    const { run, told, heldOnMain, ticks } = twoLanes((s) => {
      s.private = true;
      for (const [n, login] of [
        [1, "bob"],
        [3, "ada"],
      ] as const) {
        s.pr(n).details = {
          ...s.pr(n).details,
          author: Option.some({ login, avatarUrl: "", typename: "User" }),
        };
      }
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* heldOnMain();
        yield* ticks(30, () => run.merged().includes(3));
        expect([...run.merged()].sort()).toEqual([1, 2, 3]);
        // Told once, as stack 20 joined the queue: PR 1's joining tells billing nothing.
        expect(told.filter((t) => t.key.pr === 20).map((t) => t.authors)).toEqual([["ada"]]);
      }),
      run.layer,
    );
  });
  it.effect("left as it is by a sync while another lane runs, stays one enqueue", () => {
    const { run, heldOnMain, keysOf, ticks } = twoLanes();
    return Effect.provide(
      Effect.gen(function* () {
        yield* heldOnMain();
        // PR 4, unlabelled, joins stack 20; a webhook's sync, not a tick, reads it first.
        const s = run.gh.state;
        s.addPr(pr(4));
        s.pr(4).labels = [];
        s.pr(4).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(4).baseRefName = s.pr(3).headRefName;
        s.stacks.set(pr(20), [pr(1), pr(3), pr(4)]);
        yield* run.webhook();
        yield* TestClock.adjust(Duration.seconds(30));
        yield* (yield* Queue).runDue;
        yield* ticks(30, () => run.merged().includes(4));
        expect(run.merged()).toContain(4);
        expect(keysOf(20)).toEqual(["enqueue 1"]);
      }),
      run.layer,
    );
  });
});
