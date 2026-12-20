import { expect, it } from "@effect/vitest";
import type { StepFailed } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

// GitHub numbers a stack among the repo's PRs and issues, so the fake refuses a stack numbered as
// a PR. This test lets it, for the queue's own check: such a read fails, and writes nothing.
it.effect("a stack numbered as a PR of the read fails the read, and the next goes on", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
    }),
  );
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tick();
      expect(yield* run.laneInto("main")).toEqual(Option.some([1]));
      const s = run.gh.state;
      s.stackNumbersOfPrs = true;
      s.addPr(20);
      s.addStack(20, [15], [15]);
      const lanes = yield* run.lane();
      const events = yield* run.events();
      const writes = run.gh.log.length;
      const stored = run.statements.length;
      yield* TestClock.adjust(Duration.minutes(1));
      const failed = yield* run.tryTick();
      const error = Result.isFailure(failed) ? (failed.failure as StepFailed).failure : undefined;
      expect(error?._tag).toBe("QueueFailed");
      expect(error && "reason" in error ? error.reason : "").toContain("stack #20 ");
      // The tick's own count and time, and its wakeup again: nothing else is stored.
      const tables = run.statements
        .slice(stored)
        .filter((q) => /^\s*(insert|update|delete)/i.test(q))
        .map((q) => /(?:into|update|from)\s+"?(\w+)/i.exec(q)?.[1]);
      expect(new Set(tables)).toEqual(new Set(["meta", "wakeups"]));
      expect(run.gh.log.length).toBe(writes);
      expect(yield* run.lane()).toEqual(lanes);
      expect(yield* run.events()).toEqual(events);
      // GitHub numbered the stack apart after all.
      s.stacks.set(30, s.stacks.get(20) ?? []);
      s.stacks.delete(20);
      s.pr(15).stack = Option.some({ number: 30, baseRefName: "main" });
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.drain();
      expect(run.merged().toSorted()).toEqual([15, 20]);
      expect(yield* run.laneInto("main")).toEqual(Option.some([1]));
    }),
    run.layer,
  );
});
