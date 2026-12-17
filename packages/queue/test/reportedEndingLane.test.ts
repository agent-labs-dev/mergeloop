import { expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("finishEndingsRemovesEndedPrFromItsLaneSoRelabeledPrRecordsMergedExit", () => {
  const run = Run.new(
    new Fake((s) => {
      s.required = ["ci"];
      s.addForkPr(1);
      s.pr(1).isDraft = true;
      s.pr(1).headRepository = Option.some({
        nameWithOwner: "org/r",
        owner: { kind: "Organization" },
      });
      s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      s.addForkPr(2);
      s.pr(2).isDraft = true;
    }),
  );
  run.config = { ...run.config, webhooks: true };
  run.withForksLabeled();
  let failPullHead2 = false;
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (failPullHead2 && name === "pullHead" && args[1] === 2) {
        failPullHead2 = false;
        run.gh.state.failNext.push("pullHead");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.pr(1).isDraft = false;
      run.gh.state.behind.push("pr-1-v0");
      failPullHead2 = true;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Effect.result(run.tryTick());
      failPullHead2 = true;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Effect.result(run.tryTick());
      // Changed: a tick whose trunk's sync succeeds, which commits the ejection with its entry's
      // leaving; a labelling before it is the stated limit.
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
      const now = yield* Clock.currentTimeMillis;
      run.gh.state.behind = [];
      run.gh.state.checksOn.set("pr-1-v0", new Map([["ci", "Passed"]]));
      run.gh.state.pr(1).labels = [TRIGGER];
      yield* Effect.flatMap(Queue, (q) => q.labeled(1 as never, TRIGGER, "pr-1-v0", now));
      for (let i = 0; i < 6; i++) {
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tryTick();
      }
      const exits1 = (yield* run.exits()).filter(([n]) => n === 1);
      expect(run.merged()).toContain(1);
      expect(exits1.map(([, o]) => o)).toContain("merged");
    }),
    run.layer,
  );
});
