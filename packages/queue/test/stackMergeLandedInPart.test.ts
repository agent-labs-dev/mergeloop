// A merge whose intent is recorded and whose answer was lost, read again by its run: the stack
// landed in part only while the layers it did not land are still open. One closed meanwhile
// leaves with its unit at once, in the run's own step, with no merge failed between.
import { describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Evicted, Run } from "./support/Run.ts";

describe("a stack merge read again by its run", () => {
  it.effect("whoseUnlandedLayerClosedLeavesInTheRunsOwnStep", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
    let asked = false;
    run.onCall = (n, name) =>
      Effect.sync(() => {
        if (asked || name !== "merge") return;
        asked = true;
        // GitHub lands #1 and the step is cut before its answer; #2 is closed meanwhile.
        const s = run.gh.state;
        s.pr(1).state = "MERGED";
        s.merged.push(1);
        s.pr(2).state = "CLOSED";
        run.fault = { at: n, when: "before" };
      });
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        const store = yield* QueueStore;
        const step = (except?: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            yield* run.results(q);
            const ex = yield* Effect.exit(q.step(except));
            if (Exit.isFailure(ex)) {
              if (Result.getOrUndefined(Cause.findDefect(ex.cause)) instanceof Evicted) {
                run.evictions += 1;
              }
              return true;
            }
            return Option.isSome(ex.value);
          });
        const toNext = Effect.gen(function* () {
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
        });
        yield* q.wake;
        for (let i = 0; i < 200 && run.evictions === 0; i++) {
          if (!(yield* step())) yield* toNext;
        }
        expect(run.evictions).toBe(1);
        // The run's own steps only, no tick: the run ends, and with it the stack's enqueues.
        for (let i = 0; i < 50 && Option.isSome(yield* store.run("main")); i++) {
          if (!(yield* step(["tick"]))) yield* toNext;
        }
        expect(Option.isNone(yield* store.run("main"))).toBe(true);
        expect((yield* run.kinds(1)).at(-1)).toBe("merged-outside");
        expect((yield* run.kinds(2)).at(-1)).toBe("dequeued");
      }),
      run.layer,
    );
  });
});
