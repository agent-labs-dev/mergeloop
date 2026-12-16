// A deleted layer that was never enqueued gets no exit when the replay finishes its ending.
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("aDeletedLayerNeverEnqueuedGetsNoExit", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10, [1, 2], [1, 2]);
      s.pr(1).isDraft = true;
      s.pr(2).isDraft = true;
    }),
  );
  let cut = false;
  let acted = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (!cut && name === "removeLabel" && args[1] === 3 && args[2] === TRIGGER) {
        cut = true;
        run.fault = { at: n, when: "after" };
      } else if (cut && !acted && run.evictions > 0) {
        acted = true;
        run.gh.state.prs.delete(3);
        run.gh.state.stacks.set(10 as never, [1 as never, 2 as never]);
        run.gh.state.addPr(4);
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.addForkPr(3);
      run.gh.state.stacks.set(10 as never, [1 as never, 2 as never, 3 as never]);
      run.gh.state.pr(3).stack = Option.some({ number: 10 as never, baseRefName: "main" });
      run.gh.state.pr(3).baseRefName = "pr-2";
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect(acted).toBe(true);
      yield* TestClock.adjust(Duration.minutes(1));
      expect((yield* run.tryTick())._tag).toBe("Success");
      const marks = yield* (yield* SqlClient.SqlClient)<{
        pr: number;
      }>`SELECT pr FROM label_heads WHERE label = 'retry-checks:ending'`;
      expect(marks).toEqual([]);
      expect((yield* run.lane()).map(([n]) => n)).not.toContain(10);
      // An exit only for a PR with an enqueue open: #3 never had one.
      expect((yield* run.exits()).filter(([n]) => n === 3)).toEqual([]);
    }),
    run.layer,
  );
});
