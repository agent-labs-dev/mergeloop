import { expect, it } from "@effect/vitest";
import { NotPorted } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

for (const cut of [false, true])
  it.effect(`aRefusedStackOnAnotherTrunkWaitsForItsRunningPr:cut=${cut}`, () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\n");
      }),
    );
    run.rebase.delay = Duration.minutes(3);
    let refusing = false;
    run.review = {
      hold: () =>
        refusing
          ? Effect.fail(new NotPorted({ feature: "review", where: "test" }))
          : Effect.succeedNone,
    };
    run.at(30_000, (s) => {
      s.addPr(2);
      s.stacks.set(10 as never, [1, 2] as never);
      for (const n of [1, 2]) {
        s.pr(n).stack = Option.some({ number: 10 as never, baseRefName: "release" });
        s.pr(n).labels = [TRIGGER];
      }
      s.pr(1).baseRefName = "release";
      s.pr(2).baseRefName = "pr-1";
      refusing = true;
    });
    run.onCall = (n, name, args) =>
      Effect.sync(() => {
        if (
          cut &&
          run.fault === undefined &&
          name === "removeLabel" &&
          args[1] === 2 &&
          args[2] === TRIGGER
        )
          run.fault = { at: n, when: "after" };
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        expect(run.rebase.started).toHaveLength(1);
        if (cut) expect(run.evictions).toBe(1);
        // Main lets PR 1 go as its job sees it moved, an exit of main's enqueue that says nothing;
        // then release takes the stack, as a PR is in one lane at a time, and ejects it.
        expect({
          exits: (yield* run.exits()).filter(([n]) => n === 1).map(([, k]) => k),
          removals: run.commentsOn(1).filter((c) => c.startsWith("Left the queue")),
        }).toEqual({ exits: ["dequeued", "ejected"], removals: [] });
      }),
      run.layer,
    );
  });
