// The review's live wake for one repository (`liveReviewWake`), over the real App's clients, the
// real workspace stores and vault, and the object's real stores, GitHub scripted as a repo with
// one PR: a wake that starts a review, one that concludes and posts, one that spends its request
// budget mid-post and finishes at the next, one that meets GitHub's limit; and its requests
// counted apart from the queue's.
import { generateKeyPairSync } from "node:crypto";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber, RepoConfig, RepoName, Review } from "@mergeloop/core";
import { MAX_RATE_LIMIT_SECS, RequestCount } from "@mergeloop/github";
import { InstanceDefaults, RUST_DEFAULTS } from "@mergeloop/handlers";
import { keptOf, LEASE_MS, LIMIT_UNTOLD_MS } from "@mergeloop/review";
import * as Store from "@mergeloop/store";
import { apiKeySecret, Scope, Vault } from "@mergeloop/vault";
import { Batch, migrate, primaryServices, Settings, Workspaces } from "@mergeloop/workspace";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { HEAD, makeWorld } from "../../../packages/review/test/support/world.ts";
import {
  type LiveWakeOf,
  liveReviewWake,
  REVIEW_REQUESTS_PER_ALARM,
} from "../src/LiveReviewWake.ts";
import { type AppNow, appClients } from "../src/QueueEnv.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const T0 = 0;
const pr = (n: number) => n as PrNumber;
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const app = {
  creds: { id: 1, pem: Redacted.make(pem) },
  webhookSecret: false,
} as unknown as AppNow;
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

/** The workspace's stores on a fresh migrated database, its vault over them, the instance's defaults. */
const workspace = Layer.mergeAll(
  Vault.layerFromKeys(Redacted.make(KEY)),
  Layer.succeed(InstanceDefaults, RUST_DEFAULTS),
).pipe(
  Layer.provideMerge(Layer.mergeAll(primaryServices, Workspaces.layer)),
  Layer.provideMerge(Layer.effectDiscard(migrate)),
  Layer.provideMerge(Batch.sqlite),
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

const POST_REVIEW = "POST /repos/o/r/pulls/7/reviews";

/**
 * Repository 42 of installation 7 as its workspace has it (public, with a key for the review's
 * model), PR 7 in its queue's lane, a review of it pending; the live wake over `world`, each run's
 * start recorded and awaited.
 */
const setUp = (world: ReturnType<typeof makeWorld>, requests = REVIEW_REQUESTS_PER_ALARM) =>
  Effect.gen(function* () {
    const w = yield* Workspaces;
    yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(true), T0);
    yield* w.setRepoRead(7, 42, false, []);
    const [provider] = RepoConfig.agentModel(RUST_DEFAULTS.agent, "review");
    yield* (yield* Vault).set(Scope.installation(7), apiKeySecret(provider), "sk-fake-review");
    const o = yield* Layer.build(
      Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))),
    );
    const store = Context.get(o, Store.ReviewStore);
    const repoStore = Context.get(o, Store.RepoStore);
    yield* repoStore.saveLane("main", {
      ...Lane.emptyLane,
      entries: [
        {
          number: pr(7),
          priority: false,
          state: { kind: "waiting" },
          summary: Lane.emptyPrSummary,
          layers: [],
          heads: [],
          recheck: Option.none(),
          gaveUp: Option.none(),
          labeled: [],
        },
      ],
    });
    const r = yield* store.startReview(pr(7), HEAD, "main", Option.none(), Option.none(), T0);
    const clients = yield* Effect.provide(appClients(app, 7), world.http);
    const started: Array<string> = [];
    /** What the wake handed its parts: the counter each was built under, the start's clients, each ask. */
    const seen = {
      counters: [] as Array<unknown>,
      startClients: [] as Array<unknown>,
      asks: [] as Array<{ readonly publicUrl: string; readonly isPrivate: boolean }>,
    };
    const of: LiveWakeOf = {
      publicUrl: "https://mergeloop.example.com",
      clientsFor: (installationId) =>
        installationId === 7
          ? Effect.map(RequestCount.use(Effect.succeed), (c) => {
              seen.counters.push(c);
              return clients;
            })
          : Effect.die(`no clients for installation ${installationId}`),
      startsFor: (held, given) =>
        Effect.map(RequestCount.use(Effect.succeed), (c) => {
          seen.counters.push(c);
          seen.startClients.push(given);
          return {
            start: (ask, isPrivate) =>
              Effect.gen(function* () {
                seen.asks.push({ publicUrl: ask.place.publicUrl, isPrivate });
                started.push(`start ${held.repo} ${ask.pr} ${ask.attempt}`);
                yield* store.attemptAwaited(
                  { review: ask.review, kind: "review", attempt: ask.attempt },
                  0,
                );
                return { kind: "started" } as const;
              }),
            answer: (ask) =>
              Effect.gen(function* () {
                started.push(`answer ${held.repo} ${ask.pr} ${ask.question} ${ask.attempt}`);
                yield* store.attemptAwaited(
                  {
                    review: ask.review,
                    kind: "answer",
                    question: ask.question,
                    attempt: ask.attempt,
                  },
                  0,
                );
                return { kind: "started" } as const;
              }),
          };
        }),
      store,
      repoStore,
      heard: Context.get(o, Store.Heard),
      requests,
    };
    return { r, store, clients, started, seen, wake: liveReviewWake(of), of };
  });

/** Its run delivered failed, a second after it started. */
const deliveredFailed = (store: Store.ReviewStore["Service"], id: number) =>
  Effect.gen(function* () {
    const kept = keptOf({ kind: "failed", why: "the run failed" }, "main", null, []);
    const at = { review: id, kind: "review", attempt: 1 } as const;
    expect(yield* store.attemptDelivered(at, HEAD, kept, { kind: "conclude" }, 1)).toBe("due");
    yield* TestClock.adjust(1_000);
  });

describe("the review's live wake", () => {
  it.effect("starts a review: the repo read live, its run asked, the wake at its lease", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const { started, seen, clients, wake } = yield* setUp(world);
      expect(yield* wake(42)).toEqual({ next: Option.some(LEASE_MS), limitedUntil: Option.none() });
      expect(started).toEqual(["start o/r 7 1"]);
      // The start over the alarm's own clients; the ask with the dashboard's place and the row's
      // privacy.
      expect(seen.startClients).toEqual([clients]);
      expect(seen.startClients[0]).toBe(clients);
      expect(seen.asks).toEqual([{ publicUrl: "https://mergeloop.example.com", isPrivate: false }]);
      expect(world.seen).toEqual([
        "POST /app/installations/7/access_tokens",
        "graphql pull",
        "graphql config",
        "graphql threads",
        "GET /repos/o/r/git/ref/heads/main",
      ]);
      // A repository no workspace has: nothing read, nothing run.
      world.seen.length = 0;
      expect(yield* wake(43)).toEqual({ next: Option.none(), limitedUntil: Option.none() });
      expect(world.seen).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect("takes a question where no review is there to take: its answer's run asked", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const { r, store, started, wake } = yield* setUp(world);
      // The review concluded, sending a finding back, its post sent; a writer asks about it.
      const c = Option.getOrThrow(yield* store.claimReview(0, T0));
      const judged = Schema.decodeUnknownSync(Review.Judged)({
        id: "f1",
        kind: "other",
        title: "Is this the right timeout",
        confidence: 90,
        lean: "change",
        finding: "f",
        sent_back: true,
        asked: false,
        threaded: true,
        bar: 50,
      });
      const done = {
        status: "changes" as const,
        error: Option.none(),
        refused: false,
        ranOut: Option.none(),
        summary: "s",
        findings: [judged],
        asked: [],
      };
      yield* store.concludeReview(
        c.id,
        { kind: "claim", claim: c.claim },
        { kind: "done", done, settles: [] },
        T0,
      );
      yield* store.postDone(r.id, Option.getOrThrow(yield* store.review(r.id)).ends, T0);
      yield* store.askQuestion(r.id, "f1", "@mergeloop why?", "maint", T0, {
        perFinding: 3,
        perReview: 10,
        perDay: 50,
      });
      const held = Option.getOrThrow(yield* store.review(r.id)).claim;
      yield* wake(42);
      // Its claim, the question's take's, is its run's attempt.
      expect(started).toEqual([`answer o/r 7 q1 ${held + 1}`]);
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect("concludes the run delivered and posts it, then answers no time", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const { r, store, wake } = yield* setUp(world);
      yield* wake(42);
      yield* deliveredFailed(store, r.id);
      world.seen.length = 0;
      expect(yield* wake(42)).toEqual({ next: Option.none(), limitedUntil: Option.none() });
      expect(world.seen.filter((s) => s === POST_REVIEW)).toHaveLength(1);
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("failed");
      expect(yield* store.postsDue).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect(
    "spends its request budget mid-post: no limit for the queue, the post still owed; the next wake finishes it without posting again",
    () =>
      Effect.gen(function* () {
        // Started on a wake of its own; then a wake whose budget runs out after the review.
        const world = makeWorld();
        const { r, store, of } = yield* setUp(world);
        yield* liveReviewWake(of)(42);
        yield* deliveredFailed(store, r.id);
        world.seen.length = 0;
        const short = liveReviewWake({ ...of, requests: 12 });
        const spent = yield* short(42);
        expect(spent).toEqual({
          next: Option.some(1_000 + LIMIT_UNTOLD_MS),
          limitedUntil: Option.none(),
        });
        expect(world.seen).toHaveLength(12);
        expect(world.seen.at(-1)).toBe(POST_REVIEW);
        expect(yield* store.postsDue).toEqual([{ review: r.id, end: 1, begun: true }]);
        // The next wake, its budget whole: the review found posted by its mark, the post settled.
        yield* TestClock.adjust(LIMIT_UNTOLD_MS);
        world.seen.length = 0;
        expect(yield* liveReviewWake(of)(42)).toEqual({
          next: Option.none(),
          limitedUntil: Option.none(),
        });
        expect(world.seen).not.toContain(POST_REVIEW);
        expect(world.reviews).toHaveLength(1);
        expect(yield* store.postsDue).toEqual([]);
        expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("failed");
      }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect(
    "a start its budget stopped: started at the next wake, each wake on a counter of its own",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const { r, store, started, of } = yield* setUp(world, 4);
        const wake = liveReviewWake(of);
        // The token's mint, the PR, its config and its threads: the base's head is past it.
        expect(yield* wake(42)).toEqual({
          next: Option.some(LIMIT_UNTOLD_MS),
          limitedUntil: Option.none(),
        });
        expect(started).toEqual([]);
        const paused = Option.getOrThrow(yield* store.review(r.id));
        expect([paused.status, paused.attempts]).toEqual(["pending", 0]);
        yield* TestClock.adjust(LIMIT_UNTOLD_MS);
        // Its own four again, the token kept: the run asked, under its second claim.
        yield* wake(42);
        expect(started).toEqual(["start o/r 7 2"]);
      }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect(
    "meets GitHub's limit: its time kept for the queue, the review paused, nothing spent",
    () =>
      Effect.gen(function* () {
        const world = makeWorld({ limitOn: new Set(["graphql pull"]) });
        const { r, store, started, wake } = yield* setUp(world);
        const until = T0 + MAX_RATE_LIMIT_SECS * 1000;
        expect(yield* wake(42)).toEqual({
          next: Option.some(until),
          limitedUntil: Option.some(until),
        });
        expect(started).toEqual([]);
        const back = Option.getOrThrow(yield* store.review(r.id));
        expect([back.status, back.attempts]).toEqual(["pending", 0]);
      }).pipe(Effect.scoped, Effect.provide(workspace)),
  );
});

describe("each wake, afresh", () => {
  it.effect(
    "the repo's row read at every wake of one value: turned off, nothing read; on again and private, its run asked as private",
    () =>
      Effect.gen(function* () {
        const world = makeWorld();
        const { started, seen, wake } = yield* setUp(world);
        const w = yield* Workspaces;
        // Turned off since the alarm's own check: nothing read, nothing run.
        yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(false), T0);
        expect(yield* wake(42)).toEqual({ next: Option.none(), limitedUntil: Option.none() });
        expect([world.seen, started]).toEqual([[], []]);
        // On again, made private: the same wake value sees both.
        yield* w.setEnabled(7, { repoId: 42, name: REPO }, Option.some(true), T0);
        yield* w.setRepoRead(7, 42, true, []);
        yield* wake(42);
        expect(started).toEqual(["start o/r 7 1"]);
        expect(seen.asks.map((a) => a.isPrivate)).toEqual([true]);
      }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect("the repo's lanes and the workspace's defaults read at every wake of one value", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const { started, wake, of, store } = yield* setUp(world);
      const lane = (yield* of.repoStore.lanes)[0]?.lane ?? Lane.emptyLane;
      // Out of its lane: not asked to run.
      yield* of.repoStore.saveLane("main", Lane.emptyLane);
      yield* wake(42);
      expect(started).toEqual([]);
      // In its lane again, a new head: its run asked.
      yield* of.repoStore.saveLane("main", lane);
      world.setHead("c".repeat(40));
      yield* store.startReview(pr(7), "c".repeat(40), "main", Option.none(), Option.none(), T0);
      yield* wake(42);
      expect(started).toHaveLength(1);
      // The workspace's trigger label changed: the PR not told to merge, not asked to run.
      const settings = yield* Settings;
      yield* settings.set(
        7,
        "repo_defaults",
        { ...RepoConfig.workspaceFromSettings(RUST_DEFAULTS), label: "ship" },
        T0,
      );
      world.setHead("d".repeat(40));
      yield* store.startReview(pr(7), "d".repeat(40), "main", Option.none(), Option.none(), T0);
      yield* wake(42);
      expect(started).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it.effect("the repo's read failing is the wake's failure, not a wake with nothing to do", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const { started, wake } = yield* setUp(world);
      const w = yield* Workspaces;
      const down = new Store.StoreError({ message: "the workspace's store is busy" });
      const failed = yield* Effect.flip(
        wake(42).pipe(
          Effect.provideService(Workspaces, { ...w, liveRepo: () => Effect.fail(down) }),
        ),
      );
      expect(failed).toBe(down);
      expect([world.seen, started]).toEqual([[], []]);
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );
});

describe("the review's requests, apart from the queue's", () => {
  /** What the queue asks GitHub in its step, on its own counter: the PR, as its read sees it. */
  const queueStep = (
    clients: Effect.Success<ReturnType<typeof appClients>>,
    counter: { count: number; readonly limit: number },
  ) =>
    Effect.map(Effect.result(clients.github.pullRequest(REPO, pr(7))), (r) => r._tag).pipe(
      Effect.provideService(RequestCount, counter),
    );

  it.effect(
    "a wake that spends its whole budget, run inside the queue's counter, counts none of it there: the queue's count and outcome as without it",
    () =>
      Effect.gen(function* () {
        const outcomes: Array<unknown> = [];
        for (const withWake of [false, true]) {
          const world = makeWorld();
          const { clients, of, seen } = yield* setUp(world);
          const queue = { count: 0, limit: 900 };
          const before = yield* queueStep(clients, queue);
          const afterBefore = queue.count;
          let answer: unknown;
          if (withWake) {
            const sent = world.seen.length;
            answer = yield* liveReviewWake({ ...of, requests: 2 })(42).pipe(
              Effect.provideService(RequestCount, queue),
            );
            // The review's own: its budget spent, none of it on the queue's counter.
            expect(world.seen.length - sent).toBe(2);
            expect(queue.count).toBe(afterBefore);
            // Its clients and its start built on its own counter too, never the queue's.
            expect(seen.counters.length).toBeGreaterThan(0);
            for (const c of seen.counters) {
              expect(c).not.toBe(queue);
              expect(c).toMatchObject({ limit: 2 });
            }
          }
          const after = yield* queueStep(clients, queue);
          outcomes.push({ before, after, count: queue.count, answer });
        }
        const [without, withIt] = outcomes as Array<{
          before: string;
          after: string;
          count: number;
          answer: unknown;
        }>;
        expect([withIt?.before, withIt?.after, withIt?.count]).toEqual([
          without?.before,
          without?.after,
          without?.count,
        ]);
        expect(without?.after).toBe("Success");
        // A spent budget is no limit for the queue.
        expect(withIt?.answer).toMatchObject({ limitedUntil: Option.none() });
      }).pipe(Effect.scoped, Effect.provide(workspace)),
  );

  it("the review's budget a wake: 400 requests", () => {
    expect(REVIEW_REQUESTS_PER_ALARM).toBe(400);
  });

  it.effect("a queue whose counter is spent leaves the review's whole", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const { clients, started, wake } = yield* setUp(world);
      const queue = { count: 900, limit: 900 };
      expect(yield* queueStep(clients, queue)).toBe("Failure");
      expect(yield* wake(42).pipe(Effect.provideService(RequestCount, queue))).toEqual({
        next: Option.some(LEASE_MS),
        limitedUntil: Option.none(),
      });
      expect(started).toEqual(["start o/r 7 1"]);
      expect(queue.count).toBe(900);
    }).pipe(Effect.scoped, Effect.provide(workspace)),
  );
});
