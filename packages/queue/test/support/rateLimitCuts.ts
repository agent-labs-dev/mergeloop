// GitHub's rate limit met by a tick: the tick committed, then wrote the limit apart, and an
// eviction between them lost it. Each test cuts `RATE_CHUNK` of the scenario's commits, one at a
// time, those `pick` takes: the normal run every fifth, the sweeps every one.
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./FakeGitHub.ts";
import { type Env, Run } from "./Run.ts";

const MIN = 60_000;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
const RELEASE = "version: 1\nbranches: [release]\nfix_ci: { enabled: false }\n";

/** Two lanes, the first `branchSha` refused for 10 minutes, and every call with its time. */
const rateLimited = () => {
  const run = Run.new(
    new Fake((s) => {
      s.addBranch("release");
      s.config = Option.some(RELEASE);
      s.addPr(1);
      s.addPr(2);
      s.retarget(2, "release");
    }),
  );
  const state = { limitedAt: -1, calls: [] as Array<readonly [number, number, string]> };
  run.onCall = (_, name) =>
    Effect.map(now, (at) => {
      state.calls.push([at, run.committed, name]);
      if (name === "branchSha" && state.limitedAt < 0) {
        state.limitedAt = at;
        run.gh.state.rateLimitNext = Option.some(["branchSha", at + 10 * MIN]);
      }
    });
  return [run, state] as const;
};

/** How many commits that scenario makes whole, played once as the tests are collected. */
const RATE_CHUNK = 10;
const rateCommits = await Effect.runPromise(
  Effect.provide(
    Effect.gen(function* () {
      const [whole] = rateLimited();
      yield* against(whole, Effect.andThen(whole.webhook(), whole.quiet()));
      return whole.commits;
    }),
    TestClock.layer(),
  ),
);

export const rateLimitCuts = (pick: (at: number) => boolean) => {
  for (let from = 1; from <= rateCommits; from += RATE_CHUNK) {
    const to = Math.min(rateCommits, from + RATE_CHUNK - 1);
    const cuts = Array.from({ length: to - from + 1 }, (_, i) => from + i).filter(pick);
    if (cuts.length === 0) continue;
    it.effect(`aRateLimitIsCommittedWithTheTickThatMetIt: commits ${from} to ${to}`, () =>
      Effect.gen(function* () {
        for (const at of cuts) {
          const [run, state] = rateLimited();
          run.commitFault = at;
          yield* against(run, Effect.andThen(run.webhook(), run.quiet()));
          // Once a transaction committed after GitHub refused a call, none is made until it lifts.
          const refused = state.calls.findIndex(([, , name]) => name === "branchSha");
          if (refused < 0) continue;
          const committed = state.calls[refused]?.[1] ?? 0;
          const after = state.calls
            .slice(refused + 1)
            .filter(([t, c]) => c > committed && t < state.limitedAt + 10 * MIN);
          expect(after, `commit ${at}`).toEqual([]);
        }
      }),
    );
  }
};
