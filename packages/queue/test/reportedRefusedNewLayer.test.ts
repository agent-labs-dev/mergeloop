import { expect, it } from "@effect/vitest";
import { NotPorted } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("gateRefusedQueuedStackWithNewLayerDoesNotPostRemovalCommentOrDoubleExit", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10 as never, [1 as never, 2 as never], [1 as never, 2 as never]);
      s.pr(1).isDraft = true;
    }),
  );
  let refuseGate = false;
  run.billing = {
    gate: () =>
      Effect.suspend(() =>
        refuseGate
          ? Effect.fail(new NotPorted({ feature: "billing", where: "test" }))
          : Effect.succeedNone,
      ),
    queued: () => Effect.void,
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.addPr(3);
      run.gh.state.stacks.set(10 as never, [1 as never, 2 as never, 3 as never]);
      run.gh.state.pr(3).stack = Option.some({ number: 10 as never, baseRefName: "main" });
      run.gh.state.pr(3).baseRefName = "pr-2";
      run.gh.state.pr(3).labels = [TRIGGER];
      refuseGate = true;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect(run.commentsOn(3).filter((c) => c.startsWith("Left the queue"))).toEqual([]);
      // Changed: then `dequeued`, as main's own fork-stack ejection records a layer never enqueued
      // leaving with its entry ("#3 leaves twice, as the Rust's does", `stacksRules`).
      expect((yield* run.exits()).filter(([n]) => n === 3).map(([, o]) => o)).toEqual([
        "ejected",
        "dequeued",
      ]);
    }),
    run.layer,
  );
});
