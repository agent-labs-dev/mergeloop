// When a fork's pin cannot stand: a head saved without the time of its labelling, and a timeline
// with an item the read cannot tell. And the words of a fork's ejection at its spend's bound.
import { describe, expect, it } from "@effect/vitest";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FORK_SPEND, PIN_WAIT } from "../src/Loop.ts";
import { type DeletedLabelEvents, Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

/** PR 1 from a fork, its checks required and passing, labeled at the clock's start. */
const fork = (s: State) => {
  s.required = ["ci"];
  s.addForkPr(1);
};

/** Ticks past `PIN_WAIT`, a minute at a time. */
const pastThePinWait = (run: Run) =>
  Effect.gen(function* () {
    const minutes = Duration.toMinutes(PIN_WAIT) + 2;
    for (let i = 0; i < minutes; i++) {
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
    }
    yield* run.tryTick();
  });

describe("a fork's pin", () => {
  // As `main`'s server saves a fork's head, without the time of its labelling.
  it.effect("savedWithoutItsLabellingsTimeNeverStands", () => {
    const run = Run.new(new Fake(fork));
    run.config = { ...run.config, webhooks: true };
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, TRIGGER, "pr-1-v0"));
        yield* pastThePinWait(run);
        expect(run.merged()).toEqual([]);
        expect(yield* run.lane()).toEqual([]);
        expect(run.labels(1)).not.toContain(TRIGGER);
        expect(run.lastComment()).toContain("GitHub sent no webhook for its label");
      }),
    );
  });

  // Then its delivery comes, with the time: that pins it.
  it.effect("savedWithoutItsTimeIsReplacedByADeliveryThatHasIt", () => {
    const run = Run.new(new Fake(fork));
    run.config = { ...run.config, webhooks: true };
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, TRIGGER, "pr-1-v0"));
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 0);
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // The same fork, its delivery at the clock's start, time 0: a time like any other.
  it.effect("deliveredAtTimeZeroStands", () => {
    const run = Run.new(new Fake(fork));
    run.config = { ...run.config, webhooks: true };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 0);
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  it.effect("neverStandsWhileTheTimelineHasAnItemTheReadCannotTell", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
        s.pr(1).labelEvents = [{ kind: "unreadable" }, ...s.pr(1).labelEvents];
      }),
    ).withForksLabeled();
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tryTick();
        yield* run.tryTick();
        expect(run.merged()).toEqual([]);
        expect(yield* run.lane()).toEqual([]);
        expect(run.lastComment()).toContain("an entry MergeLoop cannot read");
      }),
    );
  });

  // Another label, on and off the PR before its labelling, deleted: what GitHub leaves of it
  // decides whether the fork's timeline can be read.
  const deleted: ReadonlyArray<[DeletedLabelEvents, boolean]> = [
    ["dropped", true],
    ["kept", true],
    ["null", false],
    ["unnamed", false],
  ];
  for (const [mode, merges] of deleted) {
    it.effect(`withAnotherLabelDeleted_${mode}_${merges ? "merges" : "never merges"}`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.repoLabels = [...s.repoLabels, "x"];
          fork(s);
          s.pr(1).labels = [];
          s.pr(1).labels = ["x"];
          s.pr(1).labels = [];
        }),
      );
      run.config = { ...run.config, webhooks: true };
      return against(
        run,
        Effect.gen(function* () {
          yield* TestClock.adjust(Duration.minutes(1));
          run.gh.state.pr(1).labels = [TRIGGER];
          yield* run.labeled(1, "pr-1-v0");
          run.gh.state.deletedLabelEvents = mode;
          run.gh.state.deleteLabel("x");
          yield* run.tryTick();
          yield* run.tryTick();
          expect(run.merged()).toEqual(merges ? [1] : []);
        }),
      );
    });
  }
});

describe("a fork at its spend's bound", () => {
  it.effect("isEjectedWithASentenceThatSaysSo", () => {
    const run = Run.new(new Fake(fork)).withForksLabeled();
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* QueueStore).spendFork(1, Option.some(0), FORK_SPEND));
        yield* run.tryTick();
        expect(run.merged()).toEqual([]);
        const said = `Ejected: its jobs and rebases since its label went on reached ${FORK_SPEND}.`;
        expect(run.commentsOn(1).some((c) => c.startsWith(`${said}\n`))).toBe(true);
        expect(yield* run.messages(1, "ejected")).toEqual([said]);
      }),
    );
  });
});
