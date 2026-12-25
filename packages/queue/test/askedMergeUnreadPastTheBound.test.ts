// A merge asked whose reply GitHub lost, then every read of its PR failing past `JOB_ERRORS_FOR`:
// the merge stays unresolved and its PR is never ejected for the failing reads; once the PR reads
// again, it is recorded merged.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { JOB_ERRORS_FOR } from "../src/Loop.ts";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a merge asked whose reply GitHub lost, its PR then unreadable past the bound", () => {
  it.effect("isRecordedMergedOnceItReadsAgainAndNeverEjected", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    let asked = false;
    let unreadable = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        // Every read of #1 fails while it is unreadable.
        if (unreadable && name === "pullRequest" && args[1] === 1) {
          run.gh.state.failNext.push("pullRequest");
        }
        if (name !== "merge" || asked) return;
        asked = true;
        // GitHub merges it, and the reply is lost; then its PR cannot be read.
        run.gh.state.mergeFails = Option.some("after");
        unreadable = true;
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => asked, 200);
        const start = yield* Clock.currentTimeMillis;
        const past = Duration.toMillis(JOB_ERRORS_FOR) + 10 * 60_000;
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (now) => now - start >= past),
          3_000,
        );
        // Past the bound, the merge is still unresolved: no exit, and nothing ejected.
        expect(yield* run.exits()).toEqual([]);
        expect(yield* run.kinds(pr(1))).not.toContain("ejected");
        unreadable = false;
        yield* run.alarms(
          Effect.map(run.exits(), (es) => es.some(([n]) => n === 1)),
          500,
        );
        yield* run.quiet(200);
        expect((yield* run.exits()).filter(([n]) => n === 1).map(([, o]) => o)).toEqual(["merged"]);
        expect(yield* run.kinds(pr(1))).not.toContain("ejected");
        expect(run.labels(pr(1))).not.toContain(FAILED);
      }),
      run.layer,
    );
  });
});
