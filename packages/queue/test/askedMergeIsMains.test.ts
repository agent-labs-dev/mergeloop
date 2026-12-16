// An entry whose merge was asked is main's to see through, whatever the tick's reads say of its PR:
// the tick's reader never holds it out, never ejects it for that, and never stops its resume.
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
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name !== "merge" || asked) return;
        asked = true;
        // GitHub merges it, and the reply is lost; then its history stops adding up.
        run.gh.state.mergeFails = Option.some("after");
        run.gh.state.miscounted.set(1, 1_000_000);
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => asked, 200);
        run.gh.state.mergeFails = Option.none();
        const start = yield* Clock.currentTimeMillis;
        const past = Duration.toMillis(JOB_ERRORS_FOR) + 10 * 60_000;
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (now) => now - start >= past),
          3_000,
        );
        expect(yield* run.kinds(pr(1))).not.toContain("ejected");
        run.gh.state.miscounted.delete(1);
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
