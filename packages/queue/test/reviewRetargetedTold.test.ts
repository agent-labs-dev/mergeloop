// A review made for another branch than the one its PR merges into now (`review_retargeted`) is
// told once, as a post given up is, where the other review holds say nothing. Leaving it for a
// review hold that says nothing tells the new hold's line once, so the comment no longer says the
// review was for the other branch: for a PR and for a stack's layer.
import { describe, expect, it } from "@effect/vitest";
import type { Hold, PrNumber } from "@mergeloop/core";
import { Loop } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const ticks = (run: Run, n: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) {
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tick();
    }
  });

const RETARGETED: Hold.Hold = { kind: "review_retargeted", reviewed_for: "release", trunk: "main" };
const REVIEWING: Hold.Hold = { kind: "reviewing" };
const CHANGES: Hold.Hold = { kind: "review_changes" };

const onHold = (run: Run, n: number) =>
  run.commentsOn(pr(n)).filter((c) => c.startsWith("On hold:"));

describe("a review made for another branch, told", () => {
  for (const stacked of [false, true])
    it.effect(
      `once on entry; leaving it for a hold said nothing of tells that once, and no more: ${stacked ? "a stack's layer" : "a PR"}`,
      () => {
        const run = Run.onTheLane(
          new Fake((s) => {
            if (stacked) s.addStack(pr(20), [pr(11), pr(12)], [pr(11), pr(12)]);
            else s.addPr(pr(12));
          }),
        );
        const held = { now: CHANGES as Hold.Hold };
        run.review = {
          hold: (_, stacked, heads) =>
            Effect.sync(() => {
              const top = heads.at(-1)?.[0] ?? 0;
              return Option.some(
                stacked
                  ? ({ kind: "layer", number: pr(top), hold: held.now } as Hold.Hold)
                  : held.now,
              );
            }),
        };
        const said = (h: Hold.Hold) =>
          Loop.onHold(stacked ? { kind: "layer", number: pr(12), hold: h } : h);
        return Effect.provide(
          Effect.gen(function* () {
            yield* run.webhook();
            yield* ticks(run, 3);
            expect(onHold(run, 12)).toEqual([]);
            held.now = RETARGETED;
            yield* ticks(run, 3);
            expect(onHold(run, 12)).toEqual([said(RETARGETED)]);
            yield* ticks(run, 3);
            expect(onHold(run, 12)).toEqual([said(RETARGETED)]);
            // Pushed: reviewing for this branch, said once, as the other branch's no longer holds it.
            held.now = REVIEWING;
            yield* ticks(run, 3);
            expect(onHold(run, 12)).toEqual([said(RETARGETED), said(REVIEWING)]);
            held.now = CHANGES;
            yield* ticks(run, 3);
            expect(onHold(run, 12)).toEqual([said(RETARGETED), said(REVIEWING)]);
          }),
          run.layer,
        );
      },
    );
});
