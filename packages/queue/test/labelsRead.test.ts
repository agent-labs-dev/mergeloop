// The label view and the outbox's label writes against the store and a fake GitHub: what a read
// settles and shows, and what a delivery makes, retires or keeps. Placed by the PR's history and
// its actors, never by a time.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber, RepoConfig } from "@mergeloop/core";
import { type Baseline, QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { asDecided, baselineOf, Reads } from "../src/Labels.ts";
import { deliver, LABEL_ATTEMPTS } from "../src/Outbox.ts";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run, seed } from "./support/Run.ts";

const LABELS = {
  trigger: TRIGGER,
  priority: "mergeloop:priority",
  failed: FAILED,
} as RepoConfig.Labels;

const pr = (n: number) => n as PrNumber;

/** Where PR `n`'s history stands on GitHub now: what a decision read now keeps. */
const now = (run: Run, n: number): Baseline =>
  baselineOf(Effect.runSync(run.gh.service().pullRequest(REPO, pr(n)))) ?? 0;

/** A label write queued as a commit queues it, placed at `after`. */
const queue = (n: number, change: "add" | "remove", label: string, after: Baseline) =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    const store = yield* RepoStore;
    yield* store.transaction(
      q.enqueue(
        { pr: n, op: { op: "label", pr: n, change, label }, label: { decided: 0, after } },
        0,
      ),
    );
  });

const effects = QueueStore.use((q) => q.labelEffects);

const view = (run: Run) => asDecided(run.gh.service(), new Reads());

describe("a read through the view", () => {
  it.effect("settlesAWriteItShowsMadeAndClaimsItsEvent", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* seed(queue(1, "remove", TRIGGER, now(run, 1)));
        const budget = { left: 10 };
        yield* deliver(REPO, budget);
        const [made] = yield* effects;
        expect(Option.isSome(made?.delivered ?? Option.none())).toBe(true);
        expect(Option.isNone(made?.settled ?? Option.some(0))).toBe(true);
        const gh = yield* view(run);
        const read = yield* gh.pullRequest(REPO, pr(1));
        expect(read.labels).toEqual([]);
        const [settled] = yield* effects;
        expect(Option.isSome(settled?.settled ?? Option.none())).toBe(true);
        expect(Option.isSome(settled?.claimed ?? Option.none())).toBe(true);
      }),
      run.layer,
    );
  });

  it.effect("neverListsAPrGitHubDoesNotListByAWriteOfTheQueues", () => {
    // A re-queue's trigger not yet made, its failed label off: GitHub lists the PR in neither
    // query, and so does the view. It joins once GitHub shows the trigger.
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(pr(1)).labels = [];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* seed(queue(1, "add", TRIGGER, now(run, 1)));
        yield* seed(queue(1, "add", FAILED, now(run, 1)));
        const snap = yield* (yield* view(run)).snapshot(REPO, LABELS);
        expect([snap.labeled, snap.failed]).toEqual([[], []]);
      }),
      run.layer,
    );
  });

  it.effect("neverShowsTheTriggerGitHubTookOffWithNoEvent", () => {
    // The queue's own add made, then the label deleted from the repo: GitHub takes it off the PR
    // and records no event. The PR is no longer listed, and the write is settled.
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const live = run.gh.state.pr(pr(1));
        live.labels = [];
        yield* seed(queue(1, "add", TRIGGER, now(run, 1)));
        yield* deliver(REPO, { left: 10 });
        expect(run.labels(pr(1))).toEqual([TRIGGER]);
        run.gh.state.deletedLabelEvents = "kept";
        run.gh.state.deleteLabel(TRIGGER);
        const snap = yield* (yield* view(run)).snapshot(REPO, LABELS);
        expect(snap.labeled).toEqual([]);
        const [e] = yield* effects;
        expect(Option.isSome(e?.settled ?? Option.none())).toBe(true);
      }),
      run.layer,
    );
  });

  it.effect("carriesTheLabelsGitHubShowedPastWhateverItShows", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* seed(queue(1, "remove", TRIGGER, now(run, 1)));
        const gh = yield* view(run);
        const read = yield* gh.pullRequest(REPO, pr(1));
        expect([read.labels, read.onGitHub]).toEqual([[], [TRIGGER]]);
        const snap = yield* gh.snapshot(REPO, LABELS);
        expect(snap.labeled).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("namesThePrAReadOfOnePrFailedFor", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        run.gh.state.outage = 1;
        const e = yield* Effect.flip((yield* view(run)).pullRequest(REPO, pr(1)));
        expect(e).toMatchObject({ _tag: "GitHubFailed", of: 1 });
      }),
      run.layer,
    );
  });

  it.effect("placesEachPrItReadsByEitherRead", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const bySnapshot = new Reads();
        yield* (yield* asDecided(run.gh.service(), bySnapshot)).snapshot(REPO, LABELS);
        expect(bySnapshot.baseline(pr(1))).toBe(1);
        const byPull = new Reads();
        yield* (yield* asDecided(run.gh.service(), byPull)).pullRequest(REPO, pr(1));
        expect(byPull.baseline(pr(1))).toBe(1);
      }),
      run.layer,
    );
  });

  it.effect("keepsTheBaselineOfItsNewestReadAgainstOneThatLags", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const reads = new Reads();
        const gh = yield* asDecided(run.gh.service(), reads);
        run.gh.state.pr(pr(1)).labels = [TRIGGER, "bug"];
        yield* gh.pullRequest(REPO, pr(1));
        const fresh = reads.baseline(pr(1));
        expect(fresh).toBe(2);
        // Lagging by one event, then by all.
        const [first] = run.gh.state.pr(pr(1)).labelEvents;
        // A read behind the queue's is no read: it fails, and the baseline stays.
        run.gh.state.laggingTimelines.set(pr(1), [first === undefined ? [] : [first], 1]);
        expect(yield* Effect.flip(gh.pullRequest(REPO, pr(1)))).toMatchObject({ of: 1 });
        run.gh.state.laggingTimelines.set(pr(1), [[], 1]);
        expect(yield* Effect.flip(gh.pullRequest(REPO, pr(1)))).toMatchObject({ of: 1 });
        expect(reads.baseline(pr(1))).toBe(fresh);
      }),
      run.layer,
    );
  });

  // Every alarm builds the queue afresh, its reads empty: what a read counted is the store's, and
  // moves forward only, whatever reads lag.
  for (const counts of [[3], [3, 2], [3, 0, 5], [5, 5, 4, 6]]) {
    it.effect(`keepsTheCountForALaterAlarm_${counts.join("_")}`, () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      return Effect.provide(
        Effect.gen(function* () {
          const q = yield* QueueStore;
          const store = yield* RepoStore;
          for (const c of counts) {
            yield* store.transaction(q.sawLabels([[1, c]], 0));
            // An alarm's reads, dropped: a fresh register learns the count from the store.
            const fresh = new Reads();
            const gh = yield* asDecided(run.gh.service(), fresh);
            run.gh.state.laggingTimelines.set(pr(1), [[], 1]);
            // Behind the stored count, the read fails; the count stored is still what it learns.
            yield* Effect.ignore(gh.pullRequest(REPO, pr(1)));
            expect(fresh.baseline(pr(1))).toBe(Math.max(...counts.slice(0, counts.indexOf(c) + 1)));
          }
        }),
        run.layer,
      );
    });
  }
});

describe("a label write delivered", () => {
  it.effect("isKeptAsRefusedOnceGitHubRefusedItAsOftenAsItIsTried", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* seed(queue(1, "remove", TRIGGER, now(run, 1)));
        run.gh.state.refusingLabelsOn = [pr(1)];
        const q = yield* QueueStore;
        for (let i = 0; i < LABEL_ATTEMPTS; i++) {
          yield* TestClock.adjust(Duration.hours(1));
          yield* deliver(REPO, { left: 10 });
        }
        const [kept] = yield* effects;
        expect(kept?.refused).toBe(true);
        expect(yield* q.due(Number.MAX_SAFE_INTEGER, 10)).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("isRetiredUnmadeAndGoneWhenAnotherActorOpposedIt", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* seed(queue(1, "remove", TRIGGER, now(run, 1)));
        // A person takes it off and puts it back: a change after the decision.
        run.gh.state.pr(pr(1)).labels = [];
        run.gh.state.pr(pr(1)).labels = [TRIGGER];
        yield* deliver(REPO, { left: 10 });
        expect(run.gh.writes("removeLabel")).toEqual([]);
        expect(run.labels(pr(1))).toEqual([TRIGGER]);
        expect(yield* effects).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("isMadeOverTheQueuesOwnLaterEventsHoweverLate", () => {
    // The queue's own write, landed after this one was decided, opposes nothing of it.
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const before = now(run, 1);
        run.gh.state.asApp(() => {
          run.gh.state.pr(pr(1)).labels = [];
          run.gh.state.pr(pr(1)).labels = [TRIGGER];
        });
        yield* seed(queue(1, "remove", TRIGGER, before));
        yield* deliver(REPO, { left: 10 });
        expect(run.labels(pr(1))).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("putsNoLabelOnAPrClosedSince", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        yield* seed(queue(1, "add", FAILED, now(run, 1)));
        run.gh.state.pr(pr(1)).state = "CLOSED";
        yield* deliver(REPO, { left: 10 });
        expect(run.labels(pr(1))).toEqual([TRIGGER]);
        expect(yield* effects).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("goesWhileABillingCountOfItsPrWaitsForItsRetry", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const store = yield* RepoStore;
        yield* seed(
          store.transaction(
            Effect.gen(function* () {
              yield* q.enqueue({ pr: 1, op: { op: "billing", pr: 1 } }, 0);
              yield* q.retry(1, 10_000_000);
            }),
          ),
        );
        yield* seed(queue(1, "add", FAILED, now(run, 1)));
        yield* deliver(REPO, { left: 10 });
        expect(run.labels(pr(1))).toEqual([TRIGGER, FAILED]);
      }),
      run.layer,
    );
  });
});
