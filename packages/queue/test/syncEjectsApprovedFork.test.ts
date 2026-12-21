import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, ReviewSettings } from "@mergeloop/core";
import { Queue, type ReviewGate } from "@mergeloop/queue";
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

// F6-523-1, as the review wrote it: the sync shows GitHub no approval of a fork it ejects in the
// same step, its review approved at its head already.
describe("a fork the sync ejects, its head already approved", () => {
  it.effect("showsGitHubNothingOfAForkPrEjectedInSyncLane", () => {
    const run = Run.new(
      new Fake((s) => {
        s.strict = true;
        s.required = ["ci"];
        s.addPr(1);
        s.pr(1).isCrossRepository = true;
        s.pr(1).headRepository = Option.none();
        s.behind.push(s.head(1));
        s.checksOn.set(s.head(1), new Map([["ci", "Pending"]]));
      }),
    );
    let delegate: ReviewGate["Service"] | undefined;
    run.review = { hold: (...a) => (delegate ? delegate.hold(...a) : Effect.succeedNone) };
    run.config = { webhooks: true };
    const approved: Array<readonly [number, string]> = [];
    // Every approval GitHub is asked for, as the call is made.
    run.onCall = (_, m, args) =>
      Effect.sync(() => {
        if (m === "approve") approved.push([args[1] as number, args[2] as string]);
      });
    return against(
      run,
      Effect.gen(function* () {
        const revStore = yield* Store.ReviewStore;
        const repoStore = yield* Store.RepoStore;
        const head1 = run.gh.state.head(1);
        yield* repoStore.transaction(
          Effect.gen(function* () {
            yield* revStore.startReview(
              pr(1),
              head1,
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
        const q = yield* Queue;
        yield* q.labeled(pr(1), "mergeloop", head1, 1000);
        yield* q.wake;
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (t) => t >= 2 * 60_000),
          5_000,
        );
        const kinds = (yield* repoStore.events(Option.some(pr(1)), 50)).map((e) => e.kind);
        expect(kinds).toContain("ejected");
        expect(approved).toEqual([]);
      }),
    );
  });
});
