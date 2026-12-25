// The tick that finishes a cut step's ending: a deleted layer that left the queue before gets no
// second exit, and the next tick runs at once, not a poll later.
import { expect, it } from "@effect/vitest";
import { RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

/**
 * Stack 10 of two drafts, queued, with draft #3 queued alone; then #3 and fork #4 join the stack,
 * whose ejection's step is cut after #4's trigger comes off; `act` runs before the replay.
 */
const cutAsForkJoins = (act: (run: Run) => void) => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10, [1, 2], [1, 2]);
      s.pr(1).isDraft = true;
      s.pr(2).isDraft = true;
      s.addPr(3);
      s.pr(3).isDraft = true;
    }),
  );
  let cut = false;
  let acted = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (!cut && name === "removeLabel" && args[1] === 4 && args[2] === TRIGGER) {
        cut = true;
        run.fault = { at: n, when: "after" };
      } else if (cut && !acted && run.evictions > 0) {
        acted = true;
        act(run);
      }
    });
  const join = Effect.sync(() => {
    const s = run.gh.state;
    s.pr(3).labels = [TRIGGER];
    s.addForkPr(4);
    s.stacks.set(10 as never, [1, 2, 3, 4] as never);
    for (const [n, base] of [
      [3, "pr-2"],
      [4, "pr-3"],
    ] as const) {
      s.pr(n).stack = Option.some({ number: 10 as never, baseRefName: "main" });
      s.pr(n).baseRefName = base;
    }
  });
  return { run, join, acted: () => acted };
};

it.effect("aDeletedLayerThatLeftTheQueueBeforeGetsNoSecondExit", () => {
  const c = cutAsForkJoins((run) => {
    run.gh.state.prs.delete(3);
    run.gh.state.stacks.set(10 as never, [1, 2, 4] as never);
    run.gh.state.pr(4).baseRefName = "pr-2";
  });
  const { run } = c;
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      // #3's one enqueue gets its exit: a person takes it out.
      run.gh.state.pr(3).labels = [];
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect((yield* run.exits()).filter(([n]) => n === 3).map(([, o]) => o)).toEqual(["dequeued"]);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* c.join;
      yield* run.tryTick();
      expect(c.acted()).toBe(true);
      yield* TestClock.adjust(Duration.minutes(1));
      expect((yield* run.tryTick())._tag).toBe("Success");
      expect((yield* run.exits()).filter(([n]) => n === 3).map(([, o]) => o)).toEqual(["dequeued"]);
    }),
    run.layer,
  );
});

it.effect("theTickThatFinishesAnEndingRunsTheNextAtOnce", () => {
  // A PR labelled while the step is down is queued by the tick right after the finishing one, at
  // the same moment.
  const c = cutAsForkJoins((run) => {
    run.gh.state.addPr(5);
    run.gh.state.pr(5).isDraft = true;
  });
  const { run } = c;
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
      yield* c.join;
      const at = new Date(yield* Clock.currentTimeMillis).toISOString();
      yield* run.tryTick();
      expect(c.acted()).toBe(true);
      const events = yield* (yield* RepoStore).events(Option.some(5 as never), 10);
      expect(events.filter((e) => e.kind === "enqueued").map((e) => e.at)).toEqual([at]);
    }),
    run.layer,
  );
});
