// A waiting unit one of whose PRs another lane holds keeps its entry, held, until that lane lets
// the PR go. It keeps its place and its notes, the units behind it go on, and nothing is said of
// the hold or its release. An entry held so holds only the layers no other lane holds: of two
// waiting stacks that want each other's PR, one is held, and both merge.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { ENQUEUED, Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

/** What the held events of PR `n` said of another lane's queue. */
const heldThere = (run: Run, n: number) =>
  Effect.map(run.messages(pr(n), "held"), (ms) => ms.filter((m) => m.includes("'s queue")));

/** Each trunk's first rebase slow, by `minutes`; later ones at once. */
const slowFirst = (run: Run, minutes: Record<string, number>) => {
  const seen = new Set<string>();
  // Each merge moves the trunk under the units still queued: more rebases than the script's
  // default before it calls a job looping.
  run.rebase.maxRebases = 20;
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

const releaseToo = (s: State, branches = "[release]") => {
  s.config = Option.some(`version: 1\nbranches: ${branches}\n`);
  s.addBranch("release");
  s.required = ["ci"];
  s.checks.set("ci", "Passed");
};

describe("a waiting unit another lane holds a PR of", () => {
  it.effect("keeps its place and its notes, and the units behind it go on", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        releaseToo(s);
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.pr(1).baseRefName = "release";
        for (const n of [1, 2])
          s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
        // On main: PR 5, then stack 20 of PR 3, then PR 6.
        s.addPr(pr(5));
        s.addStack(pr(20), [pr(3)], [pr(3)]);
        s.addPr(pr(6));
      }),
    );
    const seen = slowFirst(run, { release: 15, main: 2 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 2));
        const s = run.gh.state;
        s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(1).baseRefName = "main";
        s.stacks.set(pr(10), [pr(2)]);
        s.stacks.set(pr(20), [pr(1), pr(3)]);
        s.pr(3).baseRefName = s.pr(1).headRefName;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toContainEqual([
          pr(20),
          'Held(OtherQueue { trunk: "release", number: 1 })',
        ]);
        // A note of PR 3 at its head, as a job that passed when it ran again leaves it.
        const head = run.gh.state.head(pr(3));
        yield* seed(
          Effect.flatMap(QueueStore, (q) =>
            q.setFlake({ pr: 3, head, kind: "passed", at: 0, body: "A note." }),
          ),
        );
        const order: ReadonlyArray<number> = Option.getOrElse(
          yield* run.laneInto("main"),
          () => [],
        );
        expect(order.indexOf(pr(20))).toBeLessThan(order.indexOf(pr(6)));
        // The units behind it merge while it is held.
        yield* ticks(run, 8, () => run.merged().includes(6));
        expect(run.merged()).toContain(6);
        expect(run.merged()).not.toContain(3);
        yield* ticks(run, 30, () => run.merged().includes(3));
        expect(yield* run.kinds(pr(3))).toContain("released");
        // Not queued again: its merge comment still has its note.
        const merged = run.commentsOn(pr(3)).filter((c) => c.startsWith("Merged as "));
        expect(merged.join()).toContain("A note.");
        expect([...run.merged()].sort((a, b) => a - b)).toEqual([1, 2, 3, 5, 6]);
        expect((yield* run.kinds(pr(3))).filter((k) => k === "enqueued")).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect(
    "takes in at once a layer no lane holds, while it waits for the one another holds",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          releaseToo(s);
          s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
          s.pr(1).baseRefName = "release";
          for (const n of [1, 2])
            s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
          s.addPr(pr(5));
          s.addStack(pr(20), [pr(3)], [pr(3)]);
          s.addPr(pr(7));
        }),
      );
      const seen = slowFirst(run, { release: 15, main: 2 });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.webhook();
          yield* run.alarms(Effect.sync(() => seen.size === 2));
          // PR 1 from release's stack under PR 3, and PR 7, queued alone, on top of it.
          const s = run.gh.state;
          s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
          s.pr(1).baseRefName = "main";
          s.stacks.set(pr(10), [pr(2)]);
          s.pr(3).baseRefName = s.pr(1).headRefName;
          s.pr(7).stack = Option.some({ number: pr(20), baseRefName: "main" });
          s.pr(7).baseRefName = s.pr(3).headRefName;
          s.stacks.set(pr(20), [pr(1), pr(3), pr(7)]);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          const main = yield* run.savedLane("main");
          const held = Option.getOrUndefined(main)?.entries.find((e) => e.number === pr(20));
          expect(held?.state.kind).toBe("held");
          expect(held?.layers).toEqual([pr(3), pr(7)]);
          // PR 7 is told it joined the queue, as a layer joining a queued stack: nothing of the
          // wait. Enqueued first, then held with the stack.
          expect(run.commentsOn(pr(7)).filter((c) => c.startsWith("On hold"))).toEqual([]);
          expect(run.commentsOn(pr(7)).at(-1)).toBe(ENQUEUED);
          const kinds7 = yield* run.kinds(pr(7));
          expect(kinds7.slice(-2)).toEqual(["enqueued", "held"]);
          yield* ticks(run, 30, () => run.merged().includes(3));
          expect([...run.merged()].sort((a, b) => a - b)).toEqual([1, 2, 3, 5, 7]);
        }),
        run.layer,
      );
    },
  );

  it.effect("of two that want each other's PR, one is held, and both merge", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        releaseToo(s);
        // Main runs PR 5, stack 20 of PRs 3 and 4 waits; release runs PR 6, stack 10 of 1 and 2.
        s.addPr(pr(5));
        s.addPr(pr(6));
        s.pr(6).baseRefName = "release";
        s.addStack(pr(20), [pr(3), pr(4)], [pr(3), pr(4)]);
        for (const n of [3, 4])
          s.pr(n).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.pr(1).baseRefName = "release";
        for (const n of [1, 2])
          s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
      }),
    );
    const seen = slowFirst(run, { release: 10, main: 10 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 2));
        // PRs 2 and 4 swap stacks: each waiting stack now wants a PR the other lane holds.
        const s = run.gh.state;
        s.stacks.set(pr(20), [pr(3), pr(2)]);
        s.stacks.set(pr(10), [pr(1), pr(4)]);
        s.pr(2).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(2).baseRefName = s.pr(3).headRefName;
        s.pr(4).stack = Option.some({ number: pr(10), baseRefName: "release" });
        s.pr(4).baseRefName = s.pr(1).headRefName;
        yield* ticks(run, 30, () => run.merged().length === 6);
        expect([...run.merged()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
        // One stack was held for the other's lane, the other never: on the layer it kept, the one
        // it gave up gone to the other's, the one it wants not yet in.
        const held: Array<number> = [];
        for (const n of [1, 2, 3, 4]) {
          if ((yield* heldThere(run, n)).length > 0) held.push(n);
        }
        // Neither stack left its lane; only the layer that moved left the stack it moved from.
        for (const n of [1, 3]) {
          expect((yield* run.kinds(pr(n))).filter((k) => k === "dequeued")).toEqual([]);
        }
        expect([[1], [3]]).toContainEqual(held);
        // Released on the layer it held alone: the one let in joins it.
        for (const n of [1, 2, 3, 4].filter((n) => !held.includes(n))) {
          expect(yield* run.kinds(pr(n))).not.toContain("released");
        }
      }),
      run.layer,
    );
  });

  it.effect("names the lane that holds the PR, of three", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        releaseToo(s, "[release, next]");
        s.addBranch("next");
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.pr(1).baseRefName = "next";
        for (const n of [1, 2])
          s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "next" });
        s.addStack(pr(20), [pr(3)], [pr(3)]);
        s.addPr(pr(7));
        s.pr(7).baseRefName = "release";
      }),
    );
    const seen = slowFirst(run, { next: 15, main: 2 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.has("next") && seen.has("main")));
        const s = run.gh.state;
        s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(1).baseRefName = "main";
        s.stacks.set(pr(10), [pr(2)]);
        s.stacks.set(pr(20), [pr(1), pr(3)]);
        s.pr(3).baseRefName = s.pr(1).headRefName;
        yield* ticks(run, 30, () => run.merged().includes(3));
        expect((yield* heldThere(run, 3)).join()).toContain("#1 is in `next`'s queue");
        expect([...run.merged()].sort((a, b) => a - b)).toEqual([1, 2, 3, 7]);
      }),
      run.layer,
    );
  });
  it.effect("an entry held for any other reason still holds its PRs for another lane", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        releaseToo(s);
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.pr(1).baseRefName = "release";
        for (const n of [1, 2])
          s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
        // A draft layer holds stack 10 on release.
        s.pr(2).isDraft = true;
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* ticks(run, 2, () => false);
        // PR 1 off the stack, alone on main: main takes it only once release let it go.
        const s = run.gh.state;
        s.pr(1).stack = Option.none();
        s.pr(1).baseRefName = "main";
        s.stacks.set(pr(10), [pr(2)]);
        s.pr(2).baseRefName = "release";
        yield* ticks(run, 3, () => false);
        // Queued on release, let go by it, then queued on main: never on main while release held it.
        const kinds = (yield* run.kinds(pr(1))).filter((k) => k === "enqueued" || k === "dequeued");
        expect(kinds).toEqual(["enqueued", "dequeued", "enqueued"]);
      }),
      run.layer,
    );
  });
  it.effect(
    "a stack all of whose layers another lane holds is the unit no more: queued again, billing told",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          releaseToo(s);
          s.addPr(pr(5));
          s.addPr(pr(6));
          s.pr(6).baseRefName = "release";
          s.addStack(pr(20), [pr(3), pr(4)], [pr(3), pr(4)]);
          for (const n of [3, 4])
            s.pr(n).stack = Option.some({ number: pr(20), baseRefName: "main" });
          s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
          s.pr(1).baseRefName = "release";
          for (const n of [1, 2])
            s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
        }),
      );
      const seen = slowFirst(run, { release: 10, main: 10 });
      const told: Array<number> = [];
      run.billing = {
        gate: () => Effect.succeedNone,
        queued: (_, __, key) => Effect.sync(() => void told.push(key.pr)),
        jobStarted: () => Effect.void,
        jobRefused: () => Effect.void,
        jobEnded: () => Effect.void,
      };
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.webhook();
          yield* run.alarms(Effect.sync(() => seen.size === 2));
          // The stacks trade every layer: stack 20 on main is now PRs 1 and 2, which release's
          // stack 10 still holds, and stack 10 is now PRs 3 and 4.
          const s = run.gh.state;
          s.stacks.set(pr(20), [pr(1), pr(2)]);
          s.stacks.set(pr(10), [pr(3), pr(4)]);
          s.pr(1).baseRefName = "main";
          s.pr(3).baseRefName = "release";
          for (const n of [1, 2])
            s.pr(n).stack = Option.some({ number: pr(20), baseRefName: "main" });
          for (const n of [3, 4])
            s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          yield* ticks(run, 30, () => run.merged().length === 6);
          expect([...run.merged()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
          // Not held with none of its layers: its entry left, and the stack of PRs 1 and 2 is a
          // new enqueue.
          expect(told.filter((k) => k === 20)).toHaveLength(2);
        }),
        run.layer,
      );
    },
  );
});

/** A lane of one waiting entry, `number`, of `layers` (none for a lone PR). */
const laneOf = (number: number, layers: ReadonlyArray<number>) =>
  Lane.sync(Lane.emptyLane, [
    {
      number: pr(number),
      priority: false,
      hold: Option.none(),
      summary: Lane.emptyPrSummary,
      layers: layers.map(pr),
      pin: Option.none(),
      labeled: layers.map(pr),
    },
  ])[0];

/** `lanes` saved as each trunk's, before the first tick. */
const seeded = (lanes: Record<string, ReturnType<typeof laneOf>>) =>
  seed(
    Effect.gen(function* () {
      const store = yield* RepoStore;
      for (const [trunk, lane] of Object.entries(lanes)) {
        yield* store.transaction(store.saveLane(trunk, lane));
      }
    }),
  );

describe("held for another lane, only a stack's own entry", () => {
  it.effect("a lone PR whose PR another lane holds is not held: it leaves", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.pr(pr(2)).baseRefName = "release";
        s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* seeded({ main: laneOf(1, []), release: laneOf(10, [1, 2]) });
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("main"))).not.toContain(1);
        expect(yield* heldThere(run, 1)).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("a stack matches no entry of no layers: a lone PR's entry of its number leaves", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.addStack(pr(20), [pr(5), pr(6)], [pr(5), pr(6)]);
        // The lone PR the entry of no layers was, its label off.
        s.addPr(pr(20));
        s.pr(pr(20)).labels = [];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* seeded({ main: laneOf(20, []), release: laneOf(5, []) });
        yield* run.tick();
        expect(yield* run.lane()).not.toContainEqual([
          20,
          'Held(OtherQueue { trunk: "release", number: 5 })',
        ]);
        expect(yield* heldThere(run, 6)).toEqual([]);
      }),
      run.layer,
    );
  });
});
