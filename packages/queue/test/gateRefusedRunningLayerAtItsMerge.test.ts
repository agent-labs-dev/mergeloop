// A running PR joins a stack the gate refuses as its run reads the checks it would merge on: the
// refusal waits for the run, which restarts on the stack's change, and nothing merges past it;
// the stack then leaves once. Unrefused and unstacked, the same run merges.
import { expect, it } from "@effect/vitest";
import { NotPorted } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

for (const stacked of [false, true])
  it.effect(`aRunWhosePrJoinsARefusedStackAtItsMergeMergesNothing:stacked=${stacked}`, () => {
    const run = Run.onTheLane(new Fake((s) => s.addPr(1)));
    let refusing = false;
    run.review = {
      hold: () =>
        refusing
          ? Effect.fail(new NotPorted({ feature: "review", where: "test" }))
          : Effect.succeedNone,
    };
    const calls: Array<string> = [];
    run.onCall = (_, name) =>
      Effect.sync(() => {
        calls.push(name);
        if (stacked && !refusing && name === "checks") {
          const s = run.gh.state;
          s.addPr(2);
          s.stacks.set(10 as never, [1, 2] as never);
          for (const n of [1, 2]) {
            s.pr(n).stack = Option.some({ number: 10 as never, baseRefName: "main" });
            s.pr(n).labels = [TRIGGER];
          }
          s.pr(2).baseRefName = "pr-1";
          refusing = true;
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        if (!stacked) {
          expect(run.merged()).toEqual([1]);
          return;
        }
        expect(calls.filter((c) => c === "merge")).toEqual([]);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "restarted",
          "ejected",
        ]);
        expect({
          exits: (yield* run.exits()).map(([n, k]) => [n, k]),
          removals: run.commentsOn(1).filter((c) => c.startsWith("Left the queue")),
        }).toEqual({
          exits: [
            [1, "ejected"],
            [2, "ejected"],
          ],
          removals: [],
        });
      }),
      run.layer,
    );
  });
