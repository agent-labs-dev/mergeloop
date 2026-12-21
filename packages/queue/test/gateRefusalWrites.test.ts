// What a gate's refusal writes and when: a fork told to wait before it is labelled again, a rate
// limit hit by the refusal's labels stopping the tick, and a merge's own run refused handing its
// unit to a tick at once, not at the next poll.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { NotPorted, Queue } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
const REVIEW =
  "Ejected: MergeLoop cannot yet review this PR with its agent: this deployment runs no agent review now. Queue it again once it does, or have a maintainer turn the review off for this repo.";
const refuses = Effect.fail(new NotPorted({ feature: "review", where: "this deployment" }));
const MIN = 60_000;

describe("a gate's refusal", () => {
  it.effect("tellsAForkToWaitBeforeItIsLabelledAgain", () => {
    const run = Run.new(new Fake((s) => s.addForkPr(1)));
    run.config = { ...run.config, webhooks: true };
    run.withForksLabeled();
    run.review = { hold: () => refuses };
    return against(
      run,
      Effect.gen(function* () {
        for (let i = 0; i < 3; i++) {
          yield* run.tryTick();
          yield* TestClock.adjust(Duration.minutes(1));
        }
        const said = run.commentsOn(1).filter((c) => c.startsWith(REVIEW));
        expect(said).toHaveLength(1);
        expect(said[0]).toContain("Wait 30 seconds after its label came off");
      }),
    );
  });

  it.effect("whoseLabelWriteHitsTheRateLimitStopsTheTickUntilItLifts", () => {
    const until = 10 * MIN;
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
        s.rateLimitNext = Option.some(["addLabel", until] as const);
      }),
    );
    run.review = {
      hold: (_, __, heads) => (heads.some(([n]) => n === 1) ? refuses : Effect.succeedNone),
    };
    return against(
      run,
      Effect.gen(function* () {
        // The refusal's label write is the one call GitHub refuses: nothing more is asked of it
        // until the limit lifts.
        while ((yield* Clock.currentTimeMillis) < until) {
          yield* run.tryTick();
          yield* TestClock.adjust(Duration.minutes(1));
        }
        expect(run.gh.state.refused).toBe(1);
        for (let i = 0; i < 5; i++) {
          yield* run.tryTick();
          yield* TestClock.adjust(Duration.minutes(1));
        }
        expect(run.commentsOn(1).filter((c) => c.startsWith(REVIEW))).toHaveLength(1);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  it.effect("ofAMergeItsOwnRunAsksAgainHandsTheUnitToATickAtOnce", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.mergePending = 2;
      }),
    );
    run.config = { ...run.config, webhooks: true, poll: Duration.minutes(5) };
    // Refusing from the merge's first poll; timed from its first refusal.
    let refusing = false;
    let refusedAt: number | undefined;
    run.review = {
      hold: () =>
        refusing
          ? Effect.flatMap(Clock.currentTimeMillis, (now) => {
              refusedAt ??= now;
              return refuses;
            })
          : Effect.succeedNone,
    };
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name !== "mergeStatus" || refusing) return;
        refusing = true;
        run.gh.state.repoMergeMethods = Option.some(["squash"]);
      });
    return against(
      run,
      Effect.gen(function* () {
        // A lane on `main` merging #1, its intent left by a job.
        const store = yield* RepoStore;
        const [synced] = Lane.sync(Lane.emptyLane, [
          {
            number: 1,
            priority: false,
            hold: Option.none(),
            summary: Lane.emptyPrSummary,
            layers: [],
            pin: Option.none(),
            labeled: [],
          },
        ]);
        yield* seed(
          store.transaction(
            Effect.gen(function* () {
              yield* store.record(1, "enqueued", "added to the queue", 0);
              yield* store.saveLane("main", {
                ...Lane.activate(synced, 1),
                merging: Option.some({ number: 1, prs: [1], top: 1, head: "pr-1-v0" }),
              });
            }),
          ),
        );
        yield* Effect.flatMap(Queue, (q) => q.wake);
        yield* run.alarms(() => run.commentsOn(1).some((c) => c.startsWith(REVIEW)), 200);
        expect(refusedAt).toBeDefined();
        // Ejected by a tick armed at the refusal, not at the next poll.
        const events = yield* store.events(Option.some(1 as never), 50);
        const ejected = events.find((e) => e.kind === "ejected");
        expect(ejected && Date.parse(ejected.at) - (refusedAt ?? 0)).toBeLessThan(MIN);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });
});
