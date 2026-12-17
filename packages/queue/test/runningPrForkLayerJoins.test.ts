// A running PR that a fork layer joins in a stack is ejected with the stack by the tick's sync:
// its run retires at its next step, as its enqueue ended (`runOfAnEndedEnqueue`), and the PR
// leaves once, with no word of a removal.
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("aRunningPrAForkLayerJoinsLeavesOnce", () => {
  const run = Run.new(new Fake((s) => s.addPr(1)));
  run.withForksLabeled();
  run.rebase.delay = Duration.minutes(3);
  run.at(30_000, (s) => {
    s.addForkPr(2);
    s.stacks.set(10 as never, [1, 2] as never);
    for (const n of [1, 2]) {
      s.pr(n).stack = Option.some({ number: 10 as never, baseRefName: "main" });
      s.pr(n).labels = [TRIGGER];
    }
    s.pr(2).baseRefName = "pr-1";
  });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.webhook();
      yield* run.quiet();
      expect({
        exits: (yield* run.exits()).filter(([n]) => n === 1).map(([, k]) => k),
        removals: run.commentsOn(1).filter((c) => c.startsWith("Left the queue")),
      }).toEqual({ exits: ["ejected"], removals: [] });
    }),
    run.layer,
  );
});
