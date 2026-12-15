import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GitHub } from "@mergeloop/github";
import { Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F11-551-3: a write decided without a count never gets placed after a later person edit", () => {
  it.effect("doesNotStripPersonRetryWhenCountAppearsOnlyAfterDecision", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(pr(1));
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
      }),
    );
    let stripCount = true;
    const wrapped = Layer.fresh(
      Queue.layer(REPO).pipe(
        Layer.provide(
          Layer.effect(
            GitHub,
            Effect.map(GitHub, (gh) =>
              GitHub.of({
                ...gh,
                snapshot: (repo, labels) =>
                  Effect.map(gh.snapshot(repo, labels), (snap) =>
                    stripCount
                      ? {
                          ...snap,
                          labeled: snap.labeled.map(({ labelEventCount: _, ...r }) => r),
                          failed: snap.failed.map(({ labelEventCount: _, ...r }) => r),
                        }
                      : snap,
                  ),
                pullRequest: (repo, n) =>
                  Effect.map(gh.pullRequest(repo, n), (p) => {
                    if (!stripCount) return p;
                    const { labelEventCount: _, ...r } = p;
                    return r;
                  }),
              }),
            ),
          ),
        ),
      ),
    );
    return Effect.provide(
      Effect.provide(
        Effect.gen(function* () {
          const q = yield* Queue;
          yield* q.wake;
          for (let i = 0; i < 15; i++) {
            yield* run.results(q);
            yield* Effect.ignore(q.step());
            if ((yield* (yield* QueueStore).labelEffects).length > 0) break;
            const next = yield* q.nextAlarm;
            if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          }
          // Person fixes CI and removes + re-adds TRIGGER before any counted read arrives.
          run.gh.state.checks = new Map([["ci", "Passed"]]);
          run.gh.state.pr(pr(1)).labels = [];
          run.gh.state.pr(pr(1)).labels = [TRIGGER];
          stripCount = false;
          yield* TestClock.adjust(Duration.minutes(2));
          yield* q.step();
          yield* q.step();
          expect(run.labels(pr(1))).toContain(TRIGGER);
        }),
        wrapped,
      ),
      run.layer,
    );
  });
});
