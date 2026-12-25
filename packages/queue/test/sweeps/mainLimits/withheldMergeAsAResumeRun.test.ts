// Main's own fault, pinned as an expected failure: the same, through a merge GitHub had pending and
// rejected for its method, whose retry is withheld every time.
// To fix after the switch: count the consecutive withholds where two reads a moment apart disagree
// (review threads, heads, a stack's listing) on the run, a count any other outcome clears, on the
// job's path and a resumed merge's alike, and eject past its bound with "withheld its merge:
// <why>".
// The job's error clock is not it: a real push or hold seen at the merge, or an unrelated error,
// would eject honest PRs.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("withheld merge at JOB_ERRORS_FOR during mergeStatus", () => {
  it.effect.fails("ejectsInsteadOfConvertingJobFailedIntoAResumeRun", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.repoMergeMethods = Option.some(["merge", "squash"]);
      }),
    );
    let flipNext = 0;
    let switched = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "merge" && args[1] === 1 && args[3] === "merge") {
          run.gh.state.mergePending = 1;
          run.gh.state.repoMergeMethods = Option.some(["squash"]);
          switched = true;
        }
        if (switched && name === "mergeStatus" && args[1] === 1) flipNext = 2;
        if (flipNext > 0 && name === "pullRequest" && args[1] === 1) {
          flipNext -= 1;
          const p = run.gh.state.pr(pr(1));
          p.unresolvedThreads = p.unresolvedThreads === 0 ? 1 : 0;
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        const t0 = yield* Clock.currentTimeMillis;
        let sawResume = false;
        yield* run.alarms(
          Effect.gen(function* () {
            const r = Option.getOrUndefined(yield* (yield* QueueStore).run("main")) as
              | { readonly kind: string }
              | undefined;
            if (r?.kind === "resume") sawResume = true;
            return (
              sawResume ||
              (yield* Clock.currentTimeMillis) - t0 >= 40 * MIN ||
              (yield* run.exits()).some(([n]) => n === 1)
            );
          }),
          1_000,
        );
        expect(sawResume).toBe(false);
        expect((yield* run.exits()).filter(([n]) => n === 1).map(([, o]) => o)).toEqual([
          "ejected",
        ]);
      }),
      run.layer,
    );
  });
});
