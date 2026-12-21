import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, ReviewSettings } from "@mergeloop/core";
import type { ReviewGate } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { reviewGate } from "../../review/src/index.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const pr = (n: number) => n as PrNumber;
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env | Store.ReviewStore>) =>
  Effect.provide(body, Store.ReviewStore.layer.pipe(Layer.provideMerge(run.layer)));

describe("F7-522-1: syncLane shows nothing of a fork PR whose ejection is deferred or refused", () => {
  it.effect("doesNotApproveAForkPrWhenEjectionLabelsAreRefused", () => {
    const run = Run.new(
      new Fake((s) => {
        s.strict = true;
        s.required = ["ci"];
        s.addForkPr(1);
        s.pr(1).headRepository = Option.none();
        s.behind.push("pr-1-v0");
        s.refusingLabelsOn.push(1);
      }),
    );
    let delegate: ReviewGate["Service"] | undefined;
    run.review = { hold: (...a) => (delegate ? delegate.hold(...a) : Effect.succeedNone) };
    run.config = { webhooks: true };
    const approved: Array<readonly [number, string]> = [];
    run.onCall = (_, m, args) =>
      Effect.sync(() => {
        if (m === "approve") approved.push([args[1] as number, args[2] as string]);
      });
    return against(
      run,
      Effect.gen(function* () {
        const revStore = yield* Store.ReviewStore;
        const repoStore = yield* Store.RepoStore;
        yield* repoStore.transaction(
          Effect.gen(function* () {
            yield* revStore.startReview(
              pr(1),
              "pr-1-v0",
              "main",
              Option.some("d1"),
              Option.none(),
              100,
            );
            const c = Option.getOrThrow(yield* revStore.claimReview(600_000, 101));
            yield* revStore.finishReview(
              c.id,
              c.claim,
              {
                status: "approved",
                error: Option.none(),
                refused: false,
                ranOut: Option.none(),
                summary: "ok",
                findings: [],
                asked: [],
              },
              102,
            );
          }),
        );
        delegate = yield* reviewGate({
          repo: REPO,
          sandbox: true,
          settingsOf: () => Effect.succeed({ ...ReviewSettings.DEFAULT_SETTINGS, enabled: true }),
          now: Clock.currentTimeMillis,
        });
        yield* run.labeled(1, "pr-1-v0");
        yield* run.tryTick();
        expect(approved).toEqual([]);
      }),
    );
  });
});
