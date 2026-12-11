import { describe, expect, it } from "@effect/vitest";
import { Loop } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

// An ejection, once decided, ends as one: for its reason, at the heads judged, whatever read
// fails and wherever the step that writes it is cut.
describe("an ejection ends as the ejection decided", () => {
  it.effect("past the error bound, while the read that failed the job still fails", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.failingAlways = ["fixesUsed"];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const end =
          (yield* Clock.currentTimeMillis) + Duration.toMillis(Loop.JOB_ERRORS_FOR) + 60_000;
        yield* run.tryTick();
        yield* run.alarms(Effect.map(Clock.currentTimeMillis, (now) => now >= end));
        expect(yield* run.kinds(1)).toContain("ejected");
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.rebase.started).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("cut once its trigger label is off, for its reason and the heads judged", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    run.rebase.fail = "conflict on the judged head";
    let cut = false;
    run.onCall = (n, name, args) =>
      Effect.sync(() => {
        if (!cut && name === "removeLabel" && args[2] === TRIGGER) {
          cut = true;
          run.fault = { at: n, when: "after" };
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.evictions).toBe(1);
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "ejected"]);
        expect(yield* run.exitHeads()).toEqual([[1, "pr-1-v0"]]);
        const why = "Ejected: the rebase failed: conflict on the judged head.";
        expect(yield* run.messages(1, "ejected")).toEqual([why]);
        expect(run.commentsOn(1).at(-1)).toContain(why);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.rebase.rebases).toBe(1);
      }),
      run.layer,
    );
  });
});
