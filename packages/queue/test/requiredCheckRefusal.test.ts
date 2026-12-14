// A merge GitHub refuses for a required check it says it still expects, while the PR's heads are
// those the job tested and the check reads passed on them: GitHub has yet to catch up with its own
// checks, as after a rerun that passed. The job asks again, `CHECK_REFUSALS` times at most however
// its heads move, counted; once the count is spent, or the read shows the check not passed, it
// ejects.
// Differs from the Rust on purpose, which ejected at the first refusal.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const MIN = 60_000;
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

/** A PR whose required check passes, and a GitHub that says it expects that check `times`. */
const refusing = (
  times: number,
  check: "passed" | "failed" | "missing" | "pushed" | "lowerMissing" = "passed",
) => {
  const run = Run.new(
    new Fake((s) => {
      s.required = ["ci"];
      if (check === "lowerMissing") s.addStack(10, [1, 2], [1, 2]);
      else s.addPr(1);
    }),
  );
  let refused = 0;
  const asked: Array<number> = [];
  const merge = run.gh.mergeNow.bind(run.gh);
  run.gh.mergeNow = (number, sha, method) => {
    asked.push(run.gh.state.clock?.currentTimeMillisUnsafe() ?? 0);
    if (refused < times) {
      refused += 1;
      if (check === "failed") run.gh.state.checksOn.set(sha, new Map([["ci", "Failed"]]));
      // A required check the head does not report at all: no run of it to wait for.
      const none = new Map([["lint", "Passed"]] as const);
      if (check === "missing") run.gh.state.checksOn.set(sha, new Map(none));
      if (check === "lowerMissing") run.gh.state.checksOn.set(run.gh.state.head(1), new Map(none));
      if (check === "pushed") {
        // The author pushes as GitHub refuses: the heads are not those the job tested.
        run.gh.state.push(1, "pr-1-author");
        run.gh.state.checksOn.set("pr-1-author", new Map([["ci", "Passed"]]));
      }
      return { kind: "rejected", reason: 'Required status check "ci" is expected.' };
    }
    return merge(number, sha, method);
  };
  return { run, refused: () => refused, asked };
};

const drive = (run: Run) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    yield* Effect.flatMap(Queue, (q) => q.wake);
    yield* run.alarms(
      Effect.map(Clock.currentTimeMillis, (t) => t >= start + 30 * MIN),
      2_000,
    );
  });

describe("a merge refused for a required check that passed", () => {
  // Differs from the Rust on purpose: the Rust ejected the PR at the first refusal.
  it.effect("asksAgainAndMergesWhenTheCheckPassedOnTheSameHeads", () => {
    const { run, refused, asked } = refusing(Loop.CHECK_REFUSALS);
    return against(
      run,
      Effect.gen(function* () {
        yield* drive(run);
        // Three times at most, each a checks poll after the refusal.
        expect(Loop.CHECK_REFUSALS).toBe(3);
        expect(asked).toHaveLength(4);
        for (let i = 1; i < asked.length; i++) {
          expect((asked[i] ?? 0) - (asked[i - 1] ?? 0)).toBeGreaterThanOrEqual(
            Duration.toMillis(Loop.CHECKS_POLL),
          );
        }
        expect(refused()).toBe(Loop.CHECK_REFUSALS);
        expect(run.merged()).toEqual([1]);
        expect(yield* run.kinds(1)).not.toContain("ejected");
        expect((yield* run.kinds(1)).filter((k) => k === "merge-refused")).toHaveLength(
          Loop.CHECK_REFUSALS,
        );
      }),
    );
  });

  it.effect("ejectsOnceTheCountIsSpent", () => {
    const { run, refused } = refusing(Loop.CHECK_REFUSALS + 5);
    return against(
      run,
      Effect.gen(function* () {
        yield* drive(run);
        expect(refused()).toBe(Loop.CHECK_REFUSALS + 1);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toContain("ejected");
      }),
    );
  });

  it.effect("ejectsWhenTheReadShowsTheCheckNotPassed", () => {
    const { run, refused } = refusing(1, "failed");
    return against(
      run,
      Effect.gen(function* () {
        yield* drive(run);
        expect(refused()).toBe(1);
        expect(yield* run.kinds(1)).not.toContain("merge-refused");
      }),
    );
  });

  it.effect("ejectsWhenTheHeadsAreNotThoseItTested", () => {
    const { run, refused } = refusing(1, "pushed");
    return against(
      run,
      Effect.gen(function* () {
        yield* drive(run);
        expect(refused()).toBe(1);
        expect(yield* run.kinds(1)).not.toContain("merge-refused");
      }),
    );
  });

  it.effect("ejectsWhenTheHeadsDoNotReportTheCheck", () => {
    const { run, refused } = refusing(1, "missing");
    return against(
      run,
      Effect.gen(function* () {
        yield* drive(run);
        expect(refused()).toBe(1);
        expect(yield* run.kinds(1)).not.toContain("merge-refused");
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  it.effect("ejectsAStackWhenALowerLayerDoesNotReportTheCheck", () => {
    const { run, refused } = refusing(1, "lowerMissing");
    return against(
      run,
      Effect.gen(function* () {
        yield* drive(run);
        expect(refused()).toBe(1);
        expect(yield* run.kinds(2)).not.toContain("merge-refused");
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // However the heads move between the refusals, one job asks again `CHECK_REFUSALS` times at
  // most: a PR pushed back and forth between two heads gets no fresh count at each.
  it.effect("asksAgainAtMostTheBoundWhateverTheHeadsDo", () => {
    const { run, refused } = refusing(100);
    let pushes = 0;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        // After each refusal, before the job asks again, the author pushes the other head.
        if (name !== "checks" || refused() <= pushes) return;
        pushes += 1;
        const head = pushes % 2 === 1 ? "pr-1-B" : "pr-1-A";
        run.gh.state.push(1, head);
        run.gh.state.checksOn.set(head, new Map([["ci", "Passed"]]));
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* drive(run);
        expect(pushes).toBeGreaterThan(1);
        expect(refused()).toBeLessThanOrEqual(Loop.CHECK_REFUSALS + 1);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toContain("ejected");
      }),
    );
  });
});
