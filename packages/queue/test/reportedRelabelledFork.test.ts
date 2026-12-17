import { expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("aForkRelabelledAfterACutEndingIsAskedToBeLabelledAgain", () => {
  const run = Run.new(
    new Fake((s) => {
      s.required = ["ci"];
      s.addForkPr(1);
      s.behind.push("pr-1-v0");
      s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      s.pr(1).headRepository = Option.some({
        nameWithOwner: "org/r",
        owner: { kind: "Organization" },
      });
      s.addForkPr(2);
      s.pr(2).isDraft = true;
    }),
  );
  run.config = { ...run.config, webhooks: true };
  run.withForksLabeled();
  let failPullHead2 = true;
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (failPullHead2 && name === "pullHead" && args[1] === 2) {
        failPullHead2 = false;
        run.gh.state.failNext.push("pullHead");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* Effect.result(run.tryTick());
      yield* TestClock.adjust(Duration.seconds(35));
      const now = yield* Clock.currentTimeMillis;
      run.gh.state.behind = [];
      run.gh.state.push(1, "pr-1-v1");
      run.gh.state.checksOn.set("pr-1-v1", new Map([["ci", "Passed"]]));
      run.gh.state.pr(1).labels = [TRIGGER];
      yield* Effect.flatMap(Queue, (q) => q.labeled(1 as never, TRIGGER, "pr-1-v1", now));
      for (let i = 0; i < 8; i++) {
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tryTick();
      }
      // Changed to the stated limit: a trigger put back between the cut and the next tick is taken
      // off with the ejection decided, whose comment asks for it again.
      expect(run.merged()).toEqual([]); // was: toContain(1)
      expect(run.labels(1)).toEqual([FAILED]); // new
    }),
    run.layer,
  );
});
