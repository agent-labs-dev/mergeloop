// What each PR of a stack held for another lane is told: only what differs from what it was last
// told of its entry. The wait itself tells nothing, and changes nothing a PR was told: its PRs were
// told of the hold of its own it outranked, or that they wait. A PR new to the entry was told
// nothing of it yet, and is told where the stack stands, the hold under the wait included.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { ENQUEUED, Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

/** Each trunk's first rebase slow, by `minutes`; later ones at once. */
const slowFirst = (run: Run, minutes: Record<string, number>) => {
  const seen = new Set<string>();
  run.rebase.maxRebases = 30;
  run.rebase.custom = (job) => {
    const after = seen.has(job.trunk) ? 0 : (minutes[job.trunk] ?? 0);
    seen.add(job.trunk);
    return { after: Duration.minutes(after), result: run.rebase.rebase(job, "resolve") };
  };
  return seen;
};

const ticks = (run: Run, n: number, done: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < n && !done(); i++) {
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tick();
    }
  });

/** Release runs stack 10 of PRs 1 and 2; main has priority PR 5 ahead of stack 20 of PR 3. */
const lanes = (s: State) => {
  s.config = Option.some("version: 1\nbranches: [release]\n");
  s.addBranch("release");
  s.required = ["ci"];
  s.checks.set("ci", "Passed");
  s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
  s.pr(1).baseRefName = "release";
  for (const n of [1, 2]) s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
  s.addPr(pr(5));
  s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
  s.addStack(pr(20), [pr(3)], [pr(3)]);
};

/** PR 1 to the bottom of main's stack 20, out of stack 10; `more` layers above PR 3. */
const oneJoins20 = (s: State, more: Array<number> = []) => {
  s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
  s.pr(1).baseRefName = "main";
  s.stacks.set(pr(10), [pr(2)]);
  s.stacks.set(pr(20), [pr(1), pr(3), ...more.map(pr)]);
  s.pr(3).baseRefName = s.pr(1).headRefName;
  let below = pr(3);
  for (const n of more) {
    s.pr(pr(n)).stack = Option.some({ number: pr(20), baseRefName: "main" });
    s.pr(pr(n)).baseRefName = s.pr(below).headRefName;
    below = pr(n);
  }
};

const HELD_ON_DRAFT =
  "On hold: #3 is not ready: the PR is a draft. It keeps its place in the queue, and goes on once GitHub would merge it.";
const HELD_ON_CHANGES =
  "On hold: #3 is not ready: a reviewer requested changes, and their approval is required. It keeps its place in the queue, and goes on once GitHub would merge it.";
const HELD_ON_DRAFT_1 =
  "On hold: #1 is not ready: the PR is a draft. It keeps its place in the queue, and goes on once GitHub would merge it.";
const HELD_ON_DRAFT_3 = HELD_ON_DRAFT;
const NO_LONGER = "No longer on hold. Waiting in its place in the queue.";
const GETTING_READY =
  "Getting ready to merge: MergeLoop settles any conflict and sees its checks pass, fixing them if it can. It keeps its place in the queue.";
const REBASING_RELEASE = "Rebasing onto `release`.";
const REBASING_MAIN = "Rebasing onto `main`.";
const rebased = (sha: string) => `Rebased to ${sha}. Waiting for checks.`;
const RELEASE_RAN = [ENQUEUED, REBASING_RELEASE, rebased("pr-2-r2")];
const PR_2 = [...RELEASE_RAN, REBASING_RELEASE, rebased("pr-2-r3"), "Merged as merge-2."];

/** Stack 20 held on its draft PR 3, then for PR 1, which release holds, with `more` joining. */
const draftThenWait = (more: Array<number> = [], also?: (s: State) => void) => {
  const run = Run.onTheLane(
    new Fake((s) => {
      lanes(s);
      s.pr(3).isDraft = true;
      also?.(s);
    }),
  );
  const seen = slowFirst(run, { release: 15, main: 15 });
  const waiting = Effect.gen(function* () {
    yield* run.webhook();
    yield* run.alarms(Effect.sync(() => seen.size === 2));
    oneJoins20(run.gh.state, more);
    yield* TestClock.adjust(Duration.minutes(1));
    yield* run.tick();
  });
  /** Release lets PR 1 go, and main's next tick takes it in. */
  const letGo = Effect.gen(function* () {
    yield* ticks(run, 20, () => run.merged().includes(2));
    yield* TestClock.adjust(Duration.minutes(1));
    yield* run.tick();
  });
  return { run, waiting, letGo };
};

describe("a stack held for another lane over a hold of its own", () => {
  it.effect("a layer joining during the wait: told the hold under it, once", () => {
    const { run, waiting, letGo } = draftThenWait([7], (s) => s.addPr(pr(7)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* waiting;
        expect(yield* run.lane()).toContainEqual([
          20,
          'Held(OtherQueue { trunk: "release", number: 1, over: Layer { number: 3, hold: Draft } })',
        ]);
        expect(run.commentsOn(pr(7))).toEqual([ENQUEUED, HELD_ON_DRAFT]);
        yield* letGo;
        expect(yield* run.lane()).toContainEqual([20, "Held(Layer { number: 3, hold: Draft })"]);
        expect(run.commentsOn(pr(1))).toEqual([...RELEASE_RAN, HELD_ON_DRAFT]);
        expect(run.commentsOn(pr(2))).toEqual(PR_2);
        expect(run.commentsOn(pr(3))).toEqual([HELD_ON_DRAFT]);
        expect(run.commentsOn(pr(7))).toEqual([ENQUEUED, HELD_ON_DRAFT]);
        // Each hold recorded once, its change by the wait and back too; none again a tick later.
        yield* ticks(run, 3, () => false);
        expect(yield* run.kinds(pr(3))).toEqual(["enqueued", "held", "held", "held"]);
        expect(yield* run.kinds(pr(7))).toEqual([
          "enqueued",
          "dequeued",
          "enqueued",
          "held",
          "held",
        ]);
        expect(yield* run.kinds(pr(1))).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "restarted",
          "dequeued",
          "enqueued",
          "held",
        ]);
      }),
      run.layer,
    );
  });

  it.effect("its hold changed during the wait: each PR told the new one once", () => {
    const { run, waiting, letGo } = draftThenWait();
    return Effect.provide(
      Effect.gen(function* () {
        yield* waiting;
        const s = run.gh.state;
        s.pr(3).isDraft = false;
        s.pr(3).reviewDecision = Option.some("CHANGES_REQUESTED");
        yield* letGo;
        yield* run.quiet();
        expect(yield* run.lane()).toContainEqual([
          20,
          "Held(Layer { number: 3, hold: ChangesRequested })",
        ]);
        expect(run.commentsOn(pr(1))).toEqual([...RELEASE_RAN, HELD_ON_CHANGES]);
        expect(run.commentsOn(pr(2))).toEqual(PR_2);
        expect(run.commentsOn(pr(3))).toEqual([HELD_ON_DRAFT, HELD_ON_CHANGES]);
      }),
      run.layer,
    );
  });

  it.effect("its hold lifted during the wait: its end told once, the layer let in queued", () => {
    const { run, waiting, letGo } = draftThenWait([], (s) => s.addPr(pr(6)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* waiting;
        run.gh.state.pr(3).isDraft = false;
        yield* letGo;
        yield* run.quiet();
        expect(run.merged()).toEqual([5, 6, 2, 1, 3]);
        const tail = [REBASING_MAIN, rebased("pr-3-r5"), "Merged as merge-3."];
        expect(run.commentsOn(pr(1))).toEqual([...RELEASE_RAN, ENQUEUED, ...tail]);
        expect(run.commentsOn(pr(2))).toEqual([
          ...RELEASE_RAN,
          REBASING_RELEASE,
          rebased("pr-2-r4"),
          "Merged as merge-2.",
        ]);
        expect(run.commentsOn(pr(3))).toEqual([HELD_ON_DRAFT, NO_LONGER, ...tail]);
      }),
      run.layer,
    );
  });

  it.effect("a layer that leaves as the wait ends: its end recorded on the stack's alone", () => {
    const { run, waiting, letGo } = draftThenWait([4], (s) => s.addPr(pr(4)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* waiting;
        const s = run.gh.state;
        s.pr(3).isDraft = false;
        // PR 4 leaves stack 20 as release lets PR 1 go: a lone PR again.
        yield* ticks(run, 20, () => run.merged().includes(2));
        s.pr(4).stack = Option.none();
        s.pr(4).baseRefName = "main";
        s.stacks.set(pr(20), [pr(1), pr(3)]);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.kinds(pr(3))).toContain("released");
        expect(yield* run.kinds(pr(4))).not.toContain("released");
        yield* letGo;
        // Every PR, as it ends: what merged, its labels, its events and its comments, in order.
        expect(run.merged()).toEqual([5, 2, 1, 3, 4]);
        const ends = {
          5: {
            labels: [],
            kinds: ["enqueued", "rebasing", "published", "merged"],
            comments: [
              "Added to the queue. Waiting in its place.",
              "Rebasing onto `main`.",
              "Rebased to pr-5-r1. Waiting for checks.",
              "Merged as merge-5.",
            ],
          },
          1: {
            labels: [],
            kinds: [
              "enqueued",
              "rebasing",
              "published",
              "restarted",
              "dequeued",
              "enqueued",
              "rebasing",
              "published",
              "merged",
            ],
            comments: [
              "Added to the queue. Waiting in its place.",
              "Rebasing onto `release`.",
              "Rebased to pr-2-r2. Waiting for checks.",
              "Added to the queue. Waiting in its place.",
              "Rebasing onto `main`.",
              "Rebased to pr-3-r4. Waiting for checks.",
              "Merged as merge-3.",
            ],
          },
          2: {
            labels: [],
            kinds: [
              "enqueued",
              "rebasing",
              "published",
              "restarted",
              "rebasing",
              "published",
              "merged",
            ],
            comments: [
              "Added to the queue. Waiting in its place.",
              "Rebasing onto `release`.",
              "Rebased to pr-2-r2. Waiting for checks.",
              "Rebasing onto `release`.",
              "Rebased to pr-2-r3. Waiting for checks.",
              "Merged as merge-2.",
            ],
          },
          3: {
            labels: [],
            kinds: ["enqueued", "held", "held", "released", "rebasing", "published", "merged"],
            comments: [
              "On hold: #3 is not ready: the PR is a draft. It keeps its place in the queue, and goes on once GitHub would merge it.",
              "No longer on hold. Waiting in its place in the queue.",
              "Rebasing onto `main`.",
              "Rebased to pr-3-r4. Waiting for checks.",
              "Merged as merge-3.",
            ],
          },
          4: {
            labels: [],
            kinds: [
              "enqueued",
              "dequeued",
              "enqueued",
              "held",
              "enqueued",
              "dequeued",
              "rebasing",
              "published",
            ],
            comments: [
              "Added to the queue. Waiting in its place.",
              "On hold: #3 is not ready: the PR is a draft. It keeps its place in the queue, and goes on once GitHub would merge it.",
              "Added to the queue. Waiting in its place.",
              "Rebasing onto `main`.",
              "Rebased to pr-4-r5. Waiting for checks.",
              "Merged as merge-4.",
            ],
          },
        };
        for (const [n, end] of Object.entries(ends)) {
          expect(run.labels(pr(Number(n))), `PR ${n}`).toEqual(end.labels);
          expect(yield* run.kinds(pr(Number(n))), `PR ${n}`).toEqual(end.kinds);
          expect(run.commentsOn(pr(Number(n))), `PR ${n}`).toEqual(end.comments);
        }
      }),
      run.layer,
    );
  });

  it.effect("a layer new to the queue joining it: notes of it from before forgotten", () => {
    const { run, waiting } = draftThenWait([7], (s) => {
      s.addPr(pr(7));
      s.pr(7).labels = [];
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* seed(
          Effect.flatMap(QueueStore, (q) =>
            q.setFlake({ pr: 7, head: "pr-7-v0", kind: "reran", at: 0, body: "" }),
          ),
        );
        yield* waiting;
        expect(run.labels(pr(7))).toContain(TRIGGER);
        expect(yield* run.kinds(pr(7))).toEqual(["enqueued", "held"]);
        expect((yield* run.flakes()).filter((f) => f.pr === 7)).toEqual([]);
        // Every PR, as it ends: what merged, its labels, its events and its comments, in order.
        expect(run.merged()).toEqual([5]);
        const ends = {
          5: {
            labels: [],
            kinds: ["enqueued", "rebasing", "published", "merged"],
            comments: [
              "Added to the queue. Waiting in its place.",
              "Rebasing onto `main`.",
              "Rebased to pr-5-r1. Waiting for checks.",
              "Merged as merge-5.",
            ],
          },
          1: {
            labels: ["mergeloop"],
            kinds: ["enqueued", "rebasing", "published", "restarted"],
            comments: [
              "Added to the queue. Waiting in its place.",
              "Rebasing onto `release`.",
              "Rebased to pr-2-r2. Waiting for checks.",
            ],
          },
          2: {
            labels: ["mergeloop"],
            kinds: ["enqueued", "rebasing", "published", "restarted"],
            comments: [
              "Added to the queue. Waiting in its place.",
              "Rebasing onto `release`.",
              "Rebased to pr-2-r2. Waiting for checks.",
            ],
          },
          3: {
            labels: ["mergeloop"],
            kinds: ["enqueued", "held", "held"],
            comments: [
              "On hold: #3 is not ready: the PR is a draft. It keeps its place in the queue, and goes on once GitHub would merge it.",
            ],
          },
          7: {
            labels: ["mergeloop"],
            kinds: ["enqueued", "held"],
            comments: [
              "On hold: #3 is not ready: the PR is a draft. It keeps its place in the queue, and goes on once GitHub would merge it.",
            ],
          },
        };
        for (const [n, end] of Object.entries(ends)) {
          expect(run.labels(pr(Number(n))), `PR ${n}`).toEqual(end.labels);
          expect(yield* run.kinds(pr(Number(n))), `PR ${n}`).toEqual(end.kinds);
          expect(run.commentsOn(pr(Number(n))), `PR ${n}`).toEqual(end.comments);
        }
      }),
      run.layer,
    );
  });
});

describe("a stack getting ready, held for another lane", () => {
  it.effect("getting ready again once the wait ends: told once", () => {
    const run = Run.new(
      new Fake((s) => {
        lanes(s);
        s.pr(3).conflicting = true;
      }),
    ).jobsBesideTheLane(true);
    const seen = new Set<string>();
    run.rebase.maxRebases = 20;
    run.rebase.custom = (job) => {
      // Stack 20's own settling of its conflict takes long: it is still rebasing at the wait.
      if (job.number === 20 && job.layers.length === 1)
        return { after: Duration.minutes(30), result: run.rebase.rebase(job, "resolve") };
      const after = seen.has(job.trunk) ? 0 : job.trunk === "release" ? 10 : 25;
      seen.add(job.trunk);
      return { after: Duration.minutes(after), result: run.rebase.rebase(job, "resolve") };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => run.rebase.started.some((id) => id.includes("/20/"))));
        expect(run.commentsOn(pr(3))).toEqual([GETTING_READY]);
        const s = run.gh.state;
        oneJoins20(s);
        s.pr(3).conflicting = false;
        s.checksOn.set(s.head(pr(3)), new Map([["ci", "Pending"]]));
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toContainEqual([
          20,
          'Held(OtherQueue { trunk: "release", number: 1, over: PrepRebasing })',
        ]);
        yield* ticks(run, 15, () => run.merged().includes(2));
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toContainEqual([20, 'Held(PrepChecks { waiting: ["ci"] })']);
        expect(run.commentsOn(pr(3))).toEqual([GETTING_READY]);
        expect(run.commentsOn(pr(1))).toEqual([
          ENQUEUED,
          REBASING_RELEASE,
          rebased("pr-2-r3"),
          GETTING_READY,
        ]);
      }),
      run.layer,
    );
  });
});

describe("a PR in two entries of one lane in one tick", () => {
  it.effect("moved from a stack whose removal waits into a held one: told that hold", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
        // Release runs stack 90 of PRs 9 and 11; main has priority PR 5, stack 10 of PRs 1 and 2,
        // and stack 20 of PR 3, a draft.
        s.addStack(pr(90), [pr(9), pr(11)], [pr(9), pr(11)]);
        s.pr(9).baseRefName = "release";
        for (const n of [9, 11])
          s.pr(n).stack = Option.some({ number: pr(90), baseRefName: "release" });
        s.addPr(pr(5));
        s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.addStack(pr(20), [pr(3)], [pr(3)]);
        s.pr(3).isDraft = true;
      }),
    );
    const seen = slowFirst(run, { release: 20, main: 20 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 2));
        const s = run.gh.state;
        // PR 9, which release holds, joins stack 10: main holds stack 10 for release.
        s.pr(9).stack = Option.some({ number: pr(10), baseRefName: "main" });
        s.pr(9).baseRefName = "main";
        s.stacks.set(pr(90), [pr(11)]);
        s.stacks.set(pr(10), [pr(9), pr(1), pr(2)]);
        s.pr(1).baseRefName = s.pr(9).headRefName;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toContainEqual([
          10,
          'Held(OtherQueue { trunk: "release", number: 9 })',
        ]);
        // PR 2's label off: stack 10's removal waits half done, its entry kept with PR 1. In the
        // same tick PR 1 moves into stack 20, held on its draft: two entries of main have PR 1.
        s.pr(2).labels = [];
        s.stacks.set(pr(10), [pr(9), pr(2)]);
        s.pr(2).baseRefName = s.pr(9).headRefName;
        s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(1).baseRefName = "main";
        s.stacks.set(pr(20), [pr(1), pr(3)]);
        s.pr(3).baseRefName = s.pr(1).headRefName;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        yield* ticks(run, 25, () => run.merged().includes(11));
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[20, "Held(Layer { number: 3, hold: Draft })"]]);
        expect(run.commentsOn(pr(1))).toEqual([ENQUEUED, HELD_ON_DRAFT]);
        expect(run.commentsOn(pr(2))).toEqual([
          ENQUEUED,
          "Left the queue: the `mergeloop` label was removed. Add it again to queue it.",
        ]);
        expect(run.commentsOn(pr(3))).toEqual([HELD_ON_DRAFT]);
        expect(yield* run.kinds(pr(1))).toEqual(["enqueued", "held", "enqueued", "dequeued"]);
        expect(yield* run.kinds(pr(2))).toEqual(["enqueued", "held", "dequeued"]);
        expect(yield* run.kinds(pr(3))).toEqual(["enqueued", "held"]);
        expect(run.merged()).toEqual([5, 11]);
        const rest = {
          5: {
            kinds: ["enqueued", "rebasing", "published", "merged"],
            comments: [ENQUEUED, "Rebasing onto `main`.", rebased("pr-5-r1"), "Merged as merge-5."],
          },
          9: {
            kinds: ["enqueued", "rebasing", "published", "restarted", "dequeued"],
            comments: [ENQUEUED, REBASING_RELEASE, rebased("pr-11-r2")],
          },
          11: {
            kinds: [
              "enqueued",
              "rebasing",
              "published",
              "restarted",
              "rebasing",
              "published",
              "merged",
            ],
            comments: [
              ENQUEUED,
              REBASING_RELEASE,
              rebased("pr-11-r2"),
              REBASING_RELEASE,
              rebased("pr-11-r3"),
              "Merged as merge-11.",
            ],
          },
        };
        for (const [n, end] of Object.entries(rest)) {
          expect(run.labels(pr(Number(n))), `PR ${n}`).toEqual([]);
          expect(yield* run.kinds(pr(Number(n))), `PR ${n}`).toEqual(end.kinds);
          expect(run.commentsOn(pr(Number(n))), `PR ${n}`).toEqual(end.comments);
        }
        for (const n of [1, 3]) expect(run.labels(pr(n))).toEqual([TRIGGER]);
        expect(run.labels(pr(2))).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("a PR two entries of one lane have a word for in one sync", () => {
  it.effect("a new stack and a wait ending back into a hold told already: told the new one", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
        // Release runs stack 90 [9, 11]
        s.addStack(pr(90), [pr(9), pr(11)], [pr(9), pr(11)]);
        s.pr(9).baseRefName = "release";
        for (const n of [9, 11])
          s.pr(n).stack = Option.some({ number: pr(90), baseRefName: "release" });
        // Main: priority PR 5, PR 1 (unlabelled draft, will form stack 20), stack 10 [2, 3] (PR 3 draft).
        s.addPr(pr(1));
        s.pr(1).labels = [];
        s.pr(1).isDraft = true;
        s.addStack(pr(10), [pr(2), pr(3)], [pr(2), pr(3)]);
        s.pr(3).isDraft = true;
        s.addPr(pr(5));
        s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
        s.pr(5).conflicting = true;
      }),
    );
    const seen = slowFirst(run, { release: 10, main: 40 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 2));
        const s = run.gh.state;
        // PR 9 (held by release) joins stack 10 -> stack 10 becomes Held(OtherQueue(release, 9, over: Draft #3))
        s.pr(9).stack = Option.some({ number: pr(10), baseRefName: "main" });
        s.pr(9).baseRefName = "main";
        s.stacks.set(pr(90), [pr(11)]);
        s.stacks.set(pr(10), [pr(9), pr(2), pr(3)]);
        s.pr(2).baseRefName = s.pr(9).headRefName;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toContainEqual([
          10,
          'Held(OtherQueue { trunk: "release", number: 9, over: Layer { number: 3, hold: Draft } })',
        ]);
        // Wait until release finishes PR 11 and releases PR 9.
        yield* ticks(run, 15, () => run.merged().includes(11));
        s.pr(9).labels = [];
        s.pr(9).stack = Option.none();
        s.stacks.set(pr(10), [pr(2), pr(3)]);
        s.pr(2).baseRefName = "main";
        // Label PR 1 in NEW stack 20 [2, 1] (Draft #1): PR 1 < PR 2 so Unit 20 precedes Unit 10 in `us`!
        s.pr(1).labels = [TRIGGER];
        s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(1).baseRefName = s.pr(2).headRefName;
        s.stacks.set(pr(20), [pr(2), pr(1)]);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        // Stack 20 IS held on Draft #1 with PR 2 as its bottom layer!
        expect(yield* run.lane()).toContainEqual([20, "Held(Layer { number: 1, hold: Draft })"]);
        // Stack 10's word to PR 2, the draft it was told before the wait, replaces no other.
        expect(run.commentsOn(pr(2))).toEqual([HELD_ON_DRAFT_3, HELD_ON_DRAFT_1]);
        expect(run.commentsOn(pr(1))).toEqual([HELD_ON_DRAFT_1]);
      }),
      run.layer,
    );
  });
  it.effect(
    "its other stack newly held as a wait ends back into a hold told already: told it",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.config = Option.some("version: 1\nbranches: [release]\n");
          s.addBranch("release");
          s.required = ["ci"];
          s.checks.set("ci", "Passed");
          s.addStack(pr(90), [pr(9), pr(11)], [pr(9), pr(11)]);
          s.pr(9).baseRefName = "release";
          for (const n of [9, 11])
            s.pr(n).stack = Option.some({ number: pr(90), baseRefName: "release" });
          // PR 1 < PR 2 so Unit 20 [2, 1] precedes Unit 10 [2, 3] in `us` AND in `lane.entries`!
          s.addPr(pr(1));
          s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
          s.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
          s.addStack(pr(10), [pr(2), pr(3)], [pr(2), pr(3)]);
          s.pr(3).isDraft = true;
          s.pr(1).baseRefName = s.pr(2).headRefName;
          s.stacks.set(pr(20), [pr(2), pr(1)]);
          s.addPr(pr(5));
          s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
        }),
      );
      const seen = slowFirst(run, { release: 10, main: 40 });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.webhook();
          yield* run.alarms(Effect.sync(() => seen.size === 2));
          const s = run.gh.state;
          // PR 9 joins stack 10 -> stack 10 becomes Held(OtherQueue(release, 9, over: Draft #3))
          s.pr(9).stack = Option.some({ number: pr(10), baseRefName: "main" });
          s.pr(9).baseRefName = "main";
          s.stacks.set(pr(90), [pr(11)]);
          s.stacks.set(pr(10), [pr(9), pr(2), pr(3)]);
          s.pr(2).baseRefName = s.pr(9).headRefName;
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          const commentsBefore = [...run.commentsOn(pr(2))];
          yield* ticks(run, 15, () => run.merged().includes(11));
          s.pr(9).labels = [];
          s.pr(9).stack = Option.none();
          s.stacks.set(pr(10), [pr(2), pr(3)]);
          s.pr(2).baseRefName = "main";
          // Entry 20 transitions Waiting -> Held(Draft #1) on the same tick Entry 10 leaves OtherQueue -> Draft #3!
          s.pr(1).isDraft = true;
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          expect(yield* run.lane()).toContainEqual([20, "Held(Layer { number: 1, hold: Draft })"]);
          expect(run.commentsOn(pr(2))).toEqual([...commentsBefore, HELD_ON_DRAFT_1]);
        }),
        run.layer,
      );
    },
  );
  it.effect("a new stack and a wait ending into a new hold, two words: the later one", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
        // Release runs stack 90 [9, 11]
        s.addStack(pr(90), [pr(9), pr(11)], [pr(9), pr(11)]);
        s.pr(9).baseRefName = "release";
        for (const n of [9, 11])
          s.pr(n).stack = Option.some({ number: pr(90), baseRefName: "release" });
        // Main: priority PR 5, PR 1 (unlabelled draft, will form stack 20), stack 10 [2, 3] (PR 3 draft).
        s.addPr(pr(1));
        s.pr(1).labels = [];
        s.pr(1).isDraft = true;
        s.addStack(pr(10), [pr(2), pr(3)], [pr(2), pr(3)]);
        s.pr(3).isDraft = true;
        s.addPr(pr(5));
        s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
        s.pr(5).conflicting = true;
      }),
    );
    const seen = slowFirst(run, { release: 10, main: 40 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 2));
        const s = run.gh.state;
        // PR 9 (held by release) joins stack 10 -> stack 10 becomes Held(OtherQueue(release, 9, over: Draft #3))
        s.pr(9).stack = Option.some({ number: pr(10), baseRefName: "main" });
        s.pr(9).baseRefName = "main";
        s.stacks.set(pr(90), [pr(11)]);
        s.stacks.set(pr(10), [pr(9), pr(2), pr(3)]);
        s.pr(2).baseRefName = s.pr(9).headRefName;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toContainEqual([
          10,
          'Held(OtherQueue { trunk: "release", number: 9, over: Layer { number: 3, hold: Draft } })',
        ]);
        // Wait until release finishes PR 11 and releases PR 9.
        yield* ticks(run, 15, () => run.merged().includes(11));
        s.pr(9).labels = [];
        s.pr(9).stack = Option.none();
        s.stacks.set(pr(10), [pr(2), pr(3)]);
        s.pr(2).baseRefName = "main";
        // Label PR 1 in NEW stack 20 [2, 1] (Draft #1): PR 1 < PR 2 so Unit 20 precedes Unit 10 in `us`!
        s.pr(1).labels = [TRIGGER];
        s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(1).baseRefName = s.pr(2).headRefName;
        s.stacks.set(pr(20), [pr(2), pr(1)]);
        // Stack 10's hold changes too: two words for PR 2, each new to it.
        s.pr(3).isDraft = false;
        s.pr(3).reviewDecision = Option.some("CHANGES_REQUESTED");
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        // Stack 20 IS held on Draft #1 with PR 2 as its bottom layer!
        expect(yield* run.lane()).toContainEqual([20, "Held(Layer { number: 1, hold: Draft })"]);
        // Stack 20's word comes first in the sync, stack 10's after: the later one is told.
        expect(run.commentsOn(pr(2))).toEqual([HELD_ON_DRAFT_3, HELD_ON_CHANGES]);
        expect(run.commentsOn(pr(1))).toEqual([HELD_ON_DRAFT_1]);
      }),
      run.layer,
    );
  });
});

describe("what a PR is told, judged against the entry of the word", () => {
  it.effect("in two waiting stacks, one held now: told that hold", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
        s.addPr(pr(5));
        s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.addPr(pr(3));
        s.pr(3).baseRefName = s.pr(1).headRefName;
        s.pr(3).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.stacks.set(pr(20), [pr(1), pr(3)]);
      }),
    );
    const seen = slowFirst(run, { main: 15 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 1));
        expect(yield* run.lane()).toEqual([
          [10, "Waiting"],
          [20, "Waiting"],
          [5, "Active"],
        ]);
        run.gh.state.pr(3).isDraft = true;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(run.commentsOn(pr(1))).toEqual([ENQUEUED, HELD_ON_DRAFT_3]);
      }),
      run.layer,
    );
  });
  it.effect("unstacked from a waiting stack into a waiting lone PR: told it is queued", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
        s.addPr(pr(5));
        s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
        s.pr(5).conflicting = true;
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      }),
    );
    const seen = slowFirst(run, { main: 15 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 1));
        expect(yield* run.lane()).toEqual([
          [10, "Waiting"],
          [5, "Active"],
        ]);
        // PR 1 unstacks out of Stack 10 into a lone PR 1 (both Waiting; 1 entry before, 1 entry after!)
        const s = run.gh.state;
        s.pr(1).stack = Option.none();
        s.pr(1).baseRefName = "main";
        s.stacks.set(pr(10), [pr(2)]);
        s.pr(2).baseRefName = "main";
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toEqual([
          [10, "Waiting"],
          [1, "Waiting"],
        ]);
        expect(run.commentsOn(pr(1))).toEqual([ENQUEUED, ENQUEUED]);
      }),
      run.layer,
    );
  });
  it.effect("a lone PR a held stack's listing adds, its own entry kept: told the hold", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
        s.addPr(pr(5));
        s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
        s.addPr(pr(1));
        s.addStack(pr(20), [pr(3)], [pr(3)]);
        s.pr(3).isDraft = true;
      }),
    );
    const seen = slowFirst(run, { main: 15 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 1));
        const s = run.gh.state;
        s.stacks.set(pr(20), [pr(1), pr(3)]);
        s.pr(3).baseRefName = s.pr(1).headRefName;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(run.commentsOn(pr(1))).toEqual([ENQUEUED, HELD_ON_DRAFT_3]);
      }),
      run.layer,
    );
  });
  it.effect("the same past the lane's dequeue limit: told the hold", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
        s.addPr(pr(5));
        s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
        for (let i = 100; i < 120; i++) s.addPr(pr(i));
        // PR 125 > 119 so in `lane0` it sits AFTER all 20 leavers 100..119!
        s.addPr(pr(125));
        s.addStack(pr(200), [pr(3)], [pr(3)]);
        s.pr(3).isDraft = true;
      }),
    );
    const seen = slowFirst(run, { main: 15 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 1));
        const s = run.gh.state;
        for (let i = 100; i < 120; i++) s.pr(pr(i)).labels = [];
        s.pr(125).stack = Option.some({ number: pr(200), baseRefName: "main" });
        s.stacks.set(pr(200), [pr(125), pr(3)]);
        s.pr(3).baseRefName = s.pr(125).headRefName;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(run.commentsOn(pr(125))).toEqual([ENQUEUED, HELD_ON_DRAFT_3]);
      }),
      run.layer,
    );
  });
});
