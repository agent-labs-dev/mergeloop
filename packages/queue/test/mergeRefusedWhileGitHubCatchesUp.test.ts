// A merge GitHub refuses moments after the queue publishes a stack rebased onto a trunk that just
// moved: GitHub has yet to see the required check on the new heads, or to work out the merge
// against the new base or head. The job waits on its checks and asks again, `CHECK_REFUSALS` times
// at most, and ejects with GitHub's sentence only past that. Differs from the Rust on purpose,
// whose job ejected at the first such refusal.
// "Pull Request is not mergeable" says nothing of timing (a conflict says it too): it ejects at
// once, as the Rust's does.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const MIN = 60_000;
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

const EXPECTED = 'Required status check "ci" is expected.';
const BASE = "Base branch was modified. Review and try the merge again.";
const HEAD = "Head branch was modified. Review and try the merge again.";
const NOT_MERGEABLE = "Pull Request is not mergeable";

/**
 * A stack of #1 and #2 behind a trunk that moved, its required check green on whatever heads the
 * queue publishes, and a GitHub that refuses its merge with `reason` `times`, then merges.
 */
const refusing = (reason: string, times: number) => {
  const run = Run.new(
    new Fake((s) => {
      s.required = ["ci"];
      s.addStack(10, [1, 2], [2]);
      s.trunk = "trunk-moved";
      s.behind = [s.head(1), s.head(2)];
    }),
  );
  let refused = 0;
  const merge = run.gh.mergeNow.bind(run.gh);
  run.gh.mergeNow = (number, sha, method) => {
    if (refused < times) {
      refused += 1;
      return { kind: "rejected", reason };
    }
    return merge(number, sha, method);
  };
  return { run, refused: () => refused };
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

describe("a merge refused while GitHub catches up with a rebased stack", () => {
  // Differs from the Rust on purpose: the Rust ejected the stack, saying GitHub's sentence.
  it.effect.each([
    ["a required check it expects", EXPECTED],
    ["its base modified", BASE],
    ["its head modified", HEAD],
  ] as const)("asksAgainAndMergesWhenRefusedFor %s", ([, reason]) => {
    const { run, refused } = refusing(reason, 1);
    return against(
      run,
      Effect.gen(function* () {
        yield* drive(run);
        expect(refused()).toBe(1);
        expect(run.rebase.started).toHaveLength(1);
        expect(run.merged()).toEqual([1, 2]);
        expect(yield* run.kinds(2)).not.toContain("ejected");
        expect(yield* run.messages(2, "merge-refused")).toEqual([reason]);
      }),
    );
  });

  it.effect.each([
    ["its base modified", BASE],
    ["its head modified", HEAD],
  ] as const)("ejectsWithGitHubsSentenceOnceTheCountIsSpentFor %s", ([, reason]) => {
    const { run, refused } = refusing(reason, Loop.CHECK_REFUSALS + 5);
    return against(
      run,
      Effect.gen(function* () {
        yield* drive(run);
        expect(refused()).toBe(Loop.CHECK_REFUSALS + 1);
        expect(run.merged()).toEqual([]);
        const ejected = yield* run.messages(2, "ejected");
        expect(ejected).toHaveLength(1);
        expect(ejected[0]).toContain(reason);
      }),
    );
  });

  // As the Rust's: no telling a conflict from GitHub's lag by this sentence.
  it.effect("ejectsAtOnceWhenRefusedAsNotMergeable", () => {
    const { run, refused } = refusing(NOT_MERGEABLE, 1);
    return against(
      run,
      Effect.gen(function* () {
        yield* drive(run);
        expect(refused()).toBe(1);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(2)).not.toContain("merge-refused");
        expect(yield* run.kinds(2)).toContain("ejected");
      }),
    );
  });
});
