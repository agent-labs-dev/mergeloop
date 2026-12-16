import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("a waiting stack ejected after stackLayers fails for JOB_ERRORS_FOR", () => {
  it.effect("namesTheStackLayersFailureInsteadOfItsReadDidNotAddUp", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(9));
        s.pr(pr(9)).labels = ["mergeloop", "mergeloop:priority"];
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    let failStack = false;
    run.at(1 * MIN, () => {
      failStack = true;
    });
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (failStack && name === "stackLayers" && args[1] === 10) {
          run.gh.state.failNext.push("stackLayers");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.exits(), (es) => es.some(([n]) => n === 1)),
          600,
        );
        const msg = (yield* run.messages(pr(1), "ejected")).join();
        expect(msg).not.toContain("its read did not add up");
      }),
      run.layer,
    );
  });
});
