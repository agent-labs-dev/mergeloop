// A job that comes to a step this port has yet to bring ejects its PR once, with a comment that
// says what MergeLoop cannot yet do, and nothing of the job runs again: never retried as a failure
// of GitHub's would be.
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

/** Ticks a minute apart, long enough for a job run again to show. */
const ticks = (run: Run, n: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) {
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
    }
  });

/**
 * The steps not yet ported here, each with how a PR comes to it and what its comment says. A
 * recheck follows only a fix its agent gave up on, so none comes before fixes do.
 */
const STEPS: ReadonlyArray<[string, (s: State) => void, string]> = [
  ["Fixes", (s) => s.checks.set("ci", "Failed"), "fix a PR's failed checks with its agent"],
  [
    "Reruns",
    (s) => {
      s.checks.set("ci", "Failed");
      s.actions = true;
    },
    "run a PR's failed jobs again",
  ],
];

describe("a step not yet ported", () => {
  for (const [step, setup, cannot] of STEPS) {
    it.effect(`ejectsOnceAt${step}`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          setup(s);
        }),
      );
      return against(
        run,
        Effect.gen(function* () {
          yield* ticks(run, 5);
          const said = `Ejected: MergeLoop cannot yet ${cannot}.`;
          const kinds = yield* run.kinds(1);
          expect(kinds.filter((k) => k === "ejected" || k === "enqueued")).toEqual([
            "enqueued",
            "ejected",
          ]);
          expect(kinds.at(-1)).toBe("ejected");
          expect(yield* run.messages(1, "ejected")).toEqual([said]);
          expect(run.commentsOn(1).at(-1)?.startsWith(said)).toBe(true);
          expect(run.labels(1)).toEqual([FAILED]);
          expect(run.rebase.rebases).toBeLessThanOrEqual(1);
          expect(run.merged()).toEqual([]);
        }),
      );
    });
  }
});
