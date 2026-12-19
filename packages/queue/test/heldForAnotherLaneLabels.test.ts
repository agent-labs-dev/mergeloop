// The labels of a stack held for another lane: no lane writes a label, on or off, on a PR another
// lane holds, and a label a person took off is never put back. A layer another lane holds counts
// as labelled before: its label taken off takes the held stack out at once, and the other lane
// reads that for itself; a label taken off another layer takes the stack out half done, its entry
// kept and nothing started, until that lane lets the PR go and the next tick takes its label too.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { ENQUEUED, Run } from "./support/Run.ts";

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

/**
 * Release runs stack 10 of PRs 1 and 2 (or PR 1 alone), its first rebase 15 minutes; main has
 * priority PR 5 ahead of stack 20 of PR 3.
 */
const lanes = (lone: boolean) => (s: State) => {
  s.config = Option.some("version: 1\nbranches: [release]\n");
  s.addBranch("release");
  s.required = ["ci"];
  s.checks.set("ci", "Passed");
  if (lone) {
    s.addPr(pr(1));
    s.pr(1).baseRefName = "release";
  } else {
    s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
    s.pr(1).baseRefName = "release";
    for (const n of [1, 2]) s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
  }
  s.addPr(pr(5));
  s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
  s.addStack(pr(20), [pr(3)], [pr(3)]);
};

/** PR 1 to the bottom of main's stack 20, out of stack 10. */
const oneJoins20 = (s: State, lone: boolean) => {
  s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
  s.pr(1).baseRefName = "main";
  if (!lone) s.stacks.set(pr(10), [pr(2)]);
  s.stacks.set(pr(20), [pr(1), pr(3)]);
  s.pr(3).baseRefName = s.pr(1).headRefName;
};

/** Both lanes' first rebases running, PR 1 into stack 20, and main's entry held for it. */
const heldOn20 = (lone = false) => {
  const run = Run.onTheLane(new Fake(lanes(lone)));
  const seen = slowFirst(run, { release: 15, main: 15 });
  const held = Effect.gen(function* () {
    yield* run.webhook();
    yield* run.alarms(Effect.sync(() => seen.size === 2));
    oneJoins20(run.gh.state, lone);
    yield* run.alarms(Effect.map(run.kinds(pr(3)), (ks) => ks.includes("held")));
  });
  return { run, held };
};

/** The trigger label's writes on PRs 1, 2 and 3 since the log's `from`th call. */
const labelWrites = (run: Run, from = 0) =>
  run.gh.log
    .slice(from)
    .filter(
      ([k, n, label]) =>
        (k === "addLabel" || k === "removeLabel") &&
        label === TRIGGER &&
        [1, 2, 3].includes(Number(n)),
    )
    .map(([k, n]) => `${k} ${String(n)}`);

const LEFT = "Left the queue: the `mergeloop` label was removed. Add it again to queue it.";
const ADDED = ENQUEUED;
const merged = (n: number) => `Merged as merge-${n}.`;
const REBASING_RELEASE = "Rebasing onto `release`.";
const REBASING_MAIN = "Rebasing onto `main`.";
const rebased = (sha: string) => `Rebased to ${sha}. Waiting for checks.`;

describe("a held stack's labels, a PR of it another lane's", () => {
  it.effect(
    "its other layer's label off, the other lane's listing a call behind: that lane goes on",
    () => {
      const { run, held } = heldOn20();
      return Effect.provide(
        Effect.gen(function* () {
          yield* held;
          const s = run.gh.state;
          s.pr(3).labels = [];
          const from = run.gh.log.length;
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          // Release still holds PR 1: its label stays on, written by no lane.
          expect(run.labels(pr(1))).toContain(TRIGGER);
          expect(labelWrites(run, from)).toEqual([]);
          s.staleStacks.set(pr(10), [[pr(1), pr(2)], 1]);
          yield* run.quiet();
          expect(run.merged()).toEqual([5, 2]);
          for (const n of [1, 2, 3, 5]) expect(run.labels(pr(n))).not.toContain(TRIGGER);
          expect(yield* run.kinds(pr(1))).toEqual([
            "enqueued",
            "rebasing",
            "published",
            "restarted",
            "restarted",
            "dequeued",
          ]);
          expect(yield* run.kinds(pr(2))).toEqual([
            "enqueued",
            "rebasing",
            "published",
            "restarted",
            "restarted",
            "rebasing",
            "published",
            "merged",
          ]);
          expect(yield* run.kinds(pr(3))).toEqual(["enqueued", "held", "dequeued"]);
          expect(run.commentsOn(pr(1))).toEqual([ADDED, REBASING_RELEASE, rebased("pr-2-r2")]);
          expect(run.commentsOn(pr(2))).toEqual([
            ADDED,
            REBASING_RELEASE,
            rebased("pr-2-r2"),
            REBASING_RELEASE,
            rebased("pr-2-r3"),
            merged(2),
          ]);
          expect(run.commentsOn(pr(3))).toEqual([ADDED, LEFT]);
        }),
        run.layer,
      );
    },
  );

  it.effect("the label off the PR another lane holds: never put back, the held stack out", () => {
    const { run, held } = heldOn20();
    return Effect.provide(
      Effect.gen(function* () {
        yield* held;
        const s = run.gh.state;
        s.pr(1).labels = [];
        const from = run.gh.log.length;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        // Stack 20 out at once, PR 3's label off; PR 1's left as its author left it.
        expect(run.labels(pr(1))).not.toContain(TRIGGER);
        expect(labelWrites(run, from)).toEqual(["removeLabel 3"]);
        expect(yield* run.kinds(pr(3))).toEqual(["enqueued", "held", "dequeued"]);
        yield* run.quiet();
        expect(run.merged()).toEqual([5, 2]);
        expect(labelWrites(run, from).filter((w) => w.startsWith("addLabel"))).toEqual([]);
        for (const n of [1, 2, 3, 5]) expect(run.labels(pr(n))).not.toContain(TRIGGER);
        expect(yield* run.kinds(pr(1))).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "restarted",
          "dequeued",
        ]);
        expect(yield* run.kinds(pr(2))).not.toContain("cancelled");
        expect(run.commentsOn(pr(1))).toEqual([ADDED, REBASING_RELEASE, rebased("pr-2-r2"), LEFT]);
        expect(run.commentsOn(pr(2))).toEqual([
          ADDED,
          REBASING_RELEASE,
          rebased("pr-2-r2"),
          REBASING_RELEASE,
          rebased("pr-2-r3"),
          merged(2),
        ]);
        expect(run.commentsOn(pr(3))).toEqual([ADDED, LEFT]);
        // Every PR, as it ends: what merged, its labels, its events and its comments, in order.
        expect(run.merged()).toEqual([5, 2]);
        const ends = {
          1: {
            labels: [],
            kinds: ["enqueued", "rebasing", "published", "restarted", "dequeued"],
            comments: [
              "Added to the queue. Waiting in its place.",
              "Rebasing onto `release`.",
              "Rebased to pr-2-r2. Waiting for checks.",
              "Left the queue: the `mergeloop` label was removed. Add it again to queue it.",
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
            kinds: ["enqueued", "held", "dequeued"],
            comments: [
              "Added to the queue. Waiting in its place.",
              "Left the queue: the `mergeloop` label was removed. Add it again to queue it.",
            ],
          },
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

  it.effect(
    "the label off a lone PR another lane runs: that lane cancels it, nothing merges",
    () => {
      const { run, held } = heldOn20(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* held;
          const s = run.gh.state;
          s.pr(1).labels = [];
          const from = run.gh.log.length;
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          expect(run.labels(pr(1))).not.toContain(TRIGGER);
          yield* run.quiet();
          expect(labelWrites(run, from).filter((w) => w.startsWith("addLabel"))).toEqual([]);
          expect(run.merged()).toEqual([5]);
          for (const n of [1, 3, 5]) expect(run.labels(pr(n))).not.toContain(TRIGGER);
          expect(yield* run.kinds(pr(1))).toEqual([
            "enqueued",
            "rebasing",
            "published",
            "cancelled",
          ]);
          expect(yield* run.kinds(pr(3))).toEqual(["enqueued", "held", "dequeued"]);
          expect(run.commentsOn(pr(1))).toEqual([
            ADDED,
            REBASING_RELEASE,
            rebased("pr-1-r2"),
            LEFT,
          ]);
          expect(run.commentsOn(pr(3))).toEqual([ADDED, LEFT]);
        }),
        run.layer,
      );
    },
  );
});

describe("a stack another lane holds a PR of, its label taken off that PR", () => {
  it.effect("a stack new to the queue, no entry of it yet: out, the label never put back", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        lanes(false)(s);
        s.pr(3).labels = [];
      }),
    );
    const seen = slowFirst(run, { release: 15, main: 15 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 2));
        const s = run.gh.state;
        // Stack 20 of PRs 1 and 3, PR 3 labelled only now: main has no entry of it.
        oneJoins20(s, false);
        s.pr(3).labels = [TRIGGER];
        s.pr(1).labels = [];
        const from = run.gh.log.length;
        yield* run.quiet();
        expect(labelWrites(run, from).filter((w) => w.startsWith("addLabel"))).toEqual([]);
        expect(run.merged()).toEqual([5, 2]);
        for (const n of [1, 3]) expect(run.labels(pr(n))).not.toContain(TRIGGER);
        expect(yield* run.kinds(pr(3))).toEqual([]);
        expect(run.commentsOn(pr(3))).toEqual([]);
        // Every PR, as it ends: what merged, its labels, its events and its comments, in order.
        expect(run.merged()).toEqual([5, 2]);
        const ends = {
          1: {
            labels: [],
            kinds: ["enqueued", "rebasing", "published", "restarted", "dequeued"],
            comments: [
              "Added to the queue. Waiting in its place.",
              "Rebasing onto `release`.",
              "Rebased to pr-2-r2. Waiting for checks.",
              "Left the queue: the `mergeloop` label was removed. Add it again to queue it.",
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
          3: { labels: [], kinds: [], comments: [] },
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

  it.effect("the tick after that lane let it go: out, the label never put back", () => {
    const { run, held } = heldOn20();
    return Effect.provide(
      Effect.gen(function* () {
        yield* held;
        // Until release, which no longer lists PR 1 in stack 10, has let it go.
        const holds = Effect.map(run.savedLane("release"), (l) =>
          Option.match(l, {
            onNone: () => false,
            onSome: (lane) => lane.entries.some((e) => Lane.prs(e).includes(pr(1))),
          }),
        );
        for (let i = 0; i < 30 && (yield* holds); i++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
        }
        expect(yield* holds).toBe(false);
        expect(yield* run.lane()).toContainEqual([
          20,
          'Held(OtherQueue { trunk: "release", number: 1 })',
        ]);
        run.gh.state.pr(1).labels = [];
        const from = run.gh.log.length;
        yield* run.quiet();
        expect(labelWrites(run, from).filter((w) => w.startsWith("addLabel"))).toEqual([]);
        expect(run.merged()).not.toContain(1);
        expect(run.merged()).not.toContain(3);
        for (const n of [1, 3]) expect(run.labels(pr(n))).not.toContain(TRIGGER);
        expect(yield* run.kinds(pr(3))).toEqual(["enqueued", "held", "dequeued"]);
        expect(run.commentsOn(pr(3))).toEqual([ADDED, LEFT]);
      }),
      run.layer,
    );
  });
});

describe("a held stack's removal half done, a labelled PR of it another lane's", () => {
  it.effect("starts nothing and writes no label of it, then ends once that lane lets go", () => {
    const { run, held } = heldOn20();
    return Effect.provide(
      Effect.gen(function* () {
        yield* held;
        run.gh.state.pr(3).labels = [];
        const from = run.gh.log.length;
        const started = run.rebase.started.length;
        yield* ticks(run, 30, () => run.merged().includes(2));
        expect(run.merged()).toContain(2);
        // Meanwhile: stack 20 held as it was, nothing of it started, no label of 1 or 3 written.
        const main = Option.getOrThrow(yield* run.savedLane("main"));
        expect(main.entries.map((e) => [e.number, Lane.prs(e), e.state.kind])).toEqual([
          [20, [3], "held"],
        ]);
        expect(run.rebase.started.slice(started).filter((id) => id.includes("/20/"))).toEqual([]);
        expect(labelWrites(run, from).filter((w) => w.endsWith(" 1") || w.endsWith(" 3"))).toEqual(
          [],
        );
        expect(run.labels(pr(1))).toContain(TRIGGER);
        // The tick after: PR 1's label off, stack 20 out.
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(labelWrites(run, from).filter((w) => w.endsWith(" 1"))).toEqual(["removeLabel 1"]);
        yield* run.quiet();
        expect(run.merged()).toEqual([5, 2]);
        for (const n of [1, 2, 3]) expect(run.labels(pr(n))).not.toContain(TRIGGER);
        expect(yield* run.kinds(pr(1))).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "restarted",
          "dequeued",
        ]);
        expect(yield* run.kinds(pr(3))).toEqual(["enqueued", "held", "dequeued"]);
        expect(run.commentsOn(pr(1))).toEqual([ADDED, REBASING_RELEASE, rebased("pr-2-r2")]);
        expect(run.commentsOn(pr(3))).toEqual([ADDED, LEFT]);
        expect(
          (yield* Effect.flatMap(RepoStore, (st) => st.lanes)).flatMap((r) => r.lane.entries),
        ).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect(
    "its label put back on by its author meanwhile: queued as before, nothing taken",
    () => {
      const { run, held } = heldOn20();
      return Effect.provide(
        Effect.gen(function* () {
          yield* held;
          const s = run.gh.state;
          s.pr(3).labels = [];
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          s.pr(3).labels = [TRIGGER];
          const from = run.gh.log.length;
          yield* run.quiet();
          expect(run.merged()).toEqual([5, 2, 1, 3]);
          expect(
            labelWrites(run, from).filter((w) => w.endsWith(" 1") || w.endsWith(" 3")),
          ).toEqual(["removeLabel 1", "removeLabel 3"]);
          expect(yield* run.kinds(pr(1))).toEqual([
            "enqueued",
            "rebasing",
            "published",
            "restarted",
            "dequeued",
            "enqueued",
            "rebasing",
            "published",
            "merged",
          ]);
          expect(yield* run.kinds(pr(3))).toEqual([
            "enqueued",
            "held",
            "released",
            "rebasing",
            "published",
            "merged",
          ]);
          expect(run.commentsOn(pr(1))).toEqual([
            ADDED,
            REBASING_RELEASE,
            rebased("pr-2-r2"),
            ADDED,
            REBASING_MAIN,
            rebased("pr-3-r4"),
            merged(3),
          ]);
          expect(run.commentsOn(pr(3))).toEqual([
            ADDED,
            REBASING_MAIN,
            rebased("pr-3-r4"),
            merged(3),
          ]);
          // Every PR, as it ends: what merged, its labels, its events and its comments, in order.
          expect(run.merged()).toEqual([5, 2, 1, 3]);
          const ends = {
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
              kinds: ["enqueued", "held", "released", "rebasing", "published", "merged"],
              comments: [
                "Added to the queue. Waiting in its place.",
                "Rebasing onto `main`.",
                "Rebased to pr-3-r4. Waiting for checks.",
                "Merged as merge-3.",
              ],
            },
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
          };
          for (const [n, end] of Object.entries(ends)) {
            expect(run.labels(pr(Number(n))), `PR ${n}`).toEqual(end.labels);
            expect(yield* run.kinds(pr(Number(n))), `PR ${n}`).toEqual(end.kinds);
            expect(run.commentsOn(pr(Number(n))), `PR ${n}`).toEqual(end.comments);
          }
        }),
        run.layer,
      );
    },
  );
});

describe("a held stack's labels, the guards on another lane's PR", () => {
  it.effect("the failed label on the PR another lane holds: left on it", () => {
    const { run, held } = heldOn20();
    return Effect.provide(
      Effect.gen(function* () {
        yield* held;
        const s = run.gh.state;
        s.pr(1).labels = [TRIGGER, "mergeloop:failed"];
        const from = run.gh.log.length;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(run.labels(pr(1))).toEqual([TRIGGER, "mergeloop:failed"]);
        expect(
          run.gh.log.slice(from).filter(([k, n]) => k === "removeLabel" && Number(n) === 1),
        ).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect(
    "held on a queued branch not the default: the label off its PR there takes it out",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          lanes(false)(s);
          // Stack 20 into `next`, a queued branch, not into main.
          s.config = Option.some("version: 1\nbranches: [release, next]\n");
          s.addBranch("next");
          s.pr(3).baseRefName = "next";
          s.pr(3).stack = Option.some({ number: pr(20), baseRefName: "next" });
        }),
      );
      const seen = slowFirst(run, { release: 15, main: 15, next: 15 });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.webhook();
          yield* run.alarms(Effect.sync(() => seen.size === 3));
          const s = run.gh.state;
          s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "next" });
          s.pr(1).baseRefName = "next";
          s.stacks.set(pr(10), [pr(2)]);
          s.stacks.set(pr(20), [pr(1), pr(3)]);
          s.pr(3).baseRefName = s.pr(1).headRefName;
          yield* run.alarms(Effect.map(run.kinds(pr(3)), (ks) => ks.includes("held")));
          // PR 1's label off, which release holds: stack 20 leaves next at once, PR 3's label off.
          s.pr(1).labels = [];
          const from = run.gh.log.length;
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          // No write on PR 1, release's; PR 2's is release merging it.
          expect(labelWrites(run, from).filter((w) => !w.endsWith(" 2"))).toEqual([
            "removeLabel 3",
          ]);
          expect(run.labels(pr(3))).toEqual([]);
          expect(yield* run.kinds(pr(3))).toEqual([
            "enqueued",
            "rebasing",
            "published",
            "restarted",
            "held",
            "dequeued",
          ]);
          expect(run.commentsOn(pr(3))).toEqual([
            ADDED,
            "Rebasing onto `next`.",
            rebased("pr-3-r2"),
            LEFT,
          ]);
        }),
        run.layer,
      );
    },
  );
});
