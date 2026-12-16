// A fork PR's merge GitHub has pending, whose status read fails once: the run becomes a resumed
// merge, and what the fork spent stays spent through it.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a fork PR whose mergeStatus poll fails once", () => {
  it.effect("keepsItsSpendThroughTheResume", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addForkPr(pr(1));
        s.behind.push("pr-1-v0");
      }),
    ).withForksLabeled();
    let failedStatusOnce = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "merge" && args[1] === 1) run.gh.state.mergePending = 3;
        if (!failedStatusOnce && name === "mergeStatus" && args[1] === 1) {
          failedStatusOnce = true;
          run.gh.state.failNext.push("mergeStatus");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        let before: number | undefined;
        let atResume: number | undefined;
        yield* run.alarms(
          Effect.gen(function* () {
            const q = yield* QueueStore;
            const r = Option.getOrUndefined(yield* q.run("main")) as { kind?: string } | undefined;
            const spent = Option.getOrUndefined(
              Option.map(yield* q.forkSpent(pr(1)), (k) => k.spent),
            );
            if (r?.kind === "job") before = spent;
            if (r?.kind === "resume") {
              atResume = spent;
              return true;
            }
            return false;
          }),
          300,
        );
        expect(before).toBeDefined();
        expect(atResume).toBe(before);
      }),
      run.layer,
    );
  });
});
