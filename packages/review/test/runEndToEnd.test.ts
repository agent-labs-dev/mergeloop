// The review's pass for one repo (`Run.ts`), end to end over the GitHub client's own services,
// sharing one App as production does, and the repo's real stores: GitHub answering each request
// as a repo with PR 7 would, keeping what is written. Reviews started, delivered, concluded and
// posted in passes `wake` drives; the requests made, in order, with their bodies; the times `wake`
// answers; and a rate limit, a spent budget or a failure at each read and write.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review } from "@mergeloop/core";
import {
  App,
  GitHub,
  MAX_RATE_LIMIT_SECS,
  RequestCount,
  Reviewing,
  Tokens,
} from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { TestClock } from "effect/testing";
import * as Client from "../../github/src/Client.ts";
import { appLayer } from "../../github/test/support/app.ts";
import { INSTALLATION_TOKEN, repo } from "../../github/test/support/fake.ts";
import { keptOf } from "../src/Deliveries.ts";
import { endSaid } from "../src/Keys.ts";
import { REVIEW_MARKS } from "../src/Pass.ts";
import { openedMark, postMark } from "../src/Post.ts";
import type { QuestionAsk } from "../src/Questions.ts";
import { QUESTION_LIMITS } from "../src/Replies.ts";
import { type RunOf, reviewRun } from "../src/Run.ts";
import { POST_RETRY_MS } from "../src/Sending.ts";
import { wake } from "../src/Wake.ts";
import { LEASE_MS, RETRY_AFTER_MS, type RunAsk } from "../src/Worker.ts";

const DAY = 86_400_000;

import { finding, HEAD, makeWorld, OLD_HEAD, OURS, PR, THREAD } from "./support/world.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const sharedLayers = (http: Layer.Layer<HttpClient.HttpClient>) => {
  const app = appLayer(http);
  const tokens = Tokens.layerFixed(1, INSTALLATION_TOKEN);
  return Layer.mergeAll(
    app,
    Client.layer.pipe(Layer.provide(tokens), Layer.provide(app), Layer.provide(http)),
    Reviewing.layer.pipe(Layer.provide(tokens), Layer.provide(app), Layer.provide(http)),
  );
};

/** The pass for repo o/r over `world`, its runs' starts answering `start`, each start logged. */
const makeRun = (
  world: ReturnType<typeof makeWorld>,
  o: {
    start?: "started" | "for now";
    started?: Array<string>;
    asks?: Array<RunAsk>;
    answers?: Array<QuestionAsk>;
    botLogin?: Effect.Effect<string, unknown>;
    agentAnswers?: boolean;
    /** Each time a take claims a question, logged. */
    claims?: Array<number>;
    /** What each asking of a question came to, logged. */
    kept?: Array<string>;
    /** Whether the runner refuses every answer's run for good. */
    refuses?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const layer = sharedLayers(world.http);
    const store = yield* Store.ReviewStore;
    const repoStore = yield* Store.RepoStore;
    const heard = yield* Store.Heard;
    const made = Effect.gen(function* () {
      const app = yield* App;
      const i: RunOf = {
        repo: repo(),
        github: yield* GitHub,
        reviewing: yield* Reviewing,
        botLogin: o.botLogin ?? app.botLogin,
        place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
        store: {
          ...store,
          askQuestion: (...args) =>
            Effect.tap(store.askQuestion(...args), (a) =>
              Effect.sync(() => void o.kept?.push(a.kind)),
            ),
          claimQuestion: (stale, at) =>
            Effect.tap(store.claimQuestion(stale, at), () =>
              Effect.sync(() => void o.claims?.push(at)),
            ),
        },
        repoStore,
        heard: { ...heard, expire: heard.expireReplies },
        start: (ask) =>
          Effect.gen(function* () {
            o.started?.push(`start ${ask.repo} ${ask.pr} ${ask.attempt}`);
            o.asks?.push(ask);
            if ((o.start ?? "started") === "for now")
              return { kind: "for now", why: "the runner is busy" } as const;
            yield* store.attemptAwaited(
              { review: ask.review, kind: "review", attempt: ask.attempt },
              0,
            );
            return { kind: "started" } as const;
          }),
        answer: (ask) =>
          Effect.gen(function* () {
            o.started?.push(`answer ${ask.repo} ${ask.pr} ${ask.question} ${ask.attempt}`);
            o.answers?.push(ask);
            if (o.refuses === true) return { kind: "refused", why: "not taken" } as const;
            yield* store.attemptAwaited(
              { review: ask.review, kind: "answer", question: ask.question, attempt: ask.attempt },
              0,
            );
            return { kind: "started" } as const;
          }),
        ...(o.agentAnswers === undefined ? {} : { agentAnswers: o.agentAnswers }),
        isPrivate: Effect.succeed(false),
        defaults: Effect.succeed(defaultSettings()),
        workspaceReview: Effect.succeed(Option.none()),
        inLane: () => Effect.succeed(true),
        hasKey: () => Effect.succeed(true),
        onPlan: () => Effect.succeed(false),
      };
      return reviewRun(i);
    });
    const run = yield* Effect.provide(made, layer);
    return (now: number) => Effect.provide(run(now), layer);
  });

/** Review of PR 7 started and its run delivered `ended` at 1, a second on: its end due. */
const delivered = (
  world: ReturnType<typeof makeWorld>,
  ended: Parameters<typeof keptOf>[0],
  o: Parameters<typeof makeRun>[1] = {},
) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), 0);
    yield* wake(yield* makeRun(makeWorld({ codeowners: "src/a.ts @carol\n" })), store);
    const kept = keptOf(ended, "main", null, []);
    const at = { review: r.id, kind: "review", attempt: 1 } as const;
    expect(yield* store.attemptDelivered(at, HEAD, kept, { kind: "conclude" }, 1)).toBe("due");
    yield* TestClock.adjust(1_000);
    return { store, r, run: yield* makeRun(world, o) };
  });

/** The most GitHub's limit is waited out, a second on from 0: the transport's own bound. */
const LIMIT_UNTIL = 1_000 + MAX_RATE_LIMIT_SECS * 1000;

describe("a review, end to end", () => {
  it.effect("started, then its run delivered failed: concluded, its post sent, in order", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const started: Array<string> = [];
      const asks: Array<RunAsk> = [];
      const store = yield* Store.ReviewStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), 0);
      const run = yield* makeRun(world, { started, asks });
      // The first wake: taken, read and started; no post owed, so the App's login not read.
      const first = yield* wake(run, store);
      expect(started).toEqual(["start o/r 7 1"]);
      // The run is asked where to report: the App's installation, the repo and the public URL.
      expect(asks.map((a) => a.place)).toEqual([
        { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
      ]);
      expect(world.seen).toEqual([
        "graphql pull",
        "graphql config",
        "graphql threads",
        "GET /repos/o/r/git/ref/heads/main",
      ]);
      expect(first.passes.map((p) => p.ran?.kind)).toEqual(["started", "none"]);
      expect(first.next).toEqual(Option.some(LEASE_MS));
      world.seen.length = 0;
      const kept = keptOf({ kind: "failed", why: "the run failed" }, "main", null, []);
      const at = { review: r.id, kind: "review", attempt: 1 } as const;
      expect(yield* store.attemptDelivered(at, HEAD, kept, { kind: "conclude" }, 1)).toBe("due");
      yield* TestClock.adjust(1_000);
      const second = yield* wake(run, store);
      expect(world.seen).toEqual([
        "graphql pull",
        "graphql config",
        "graphql codeowners .github/CODEOWNERS",
        "graphql codeowners CODEOWNERS",
        "graphql codeowners docs/CODEOWNERS",
        "graphql pull",
        "graphql config",
        "graphql thread comments",
        "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
        "GET /repos/o/r/pulls/7/files?per_page=1",
        "GET /app",
        "POST /repos/o/r/pulls/7/reviews",
        "graphql thread comments",
      ]);
      expect(second.next).toEqual(Option.none());
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("failed");
      expect(yield* store.postsDue).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "reviewed with findings: comments, the opened list, a reply, a thread cleared, owners asked, its own request for changes dismissed",
    () =>
      Effect.gen(function* () {
        const existing = "Existing asked finding";
        const world = makeWorld({
          codeowners: "src/a.ts @carol @o/core\nsrc/b.ts @ada @dave\n",
          author: "ada",
          initialThreads: [
            THREAD("T_EXIST", 101, existing, true),
            THREAD("T_CLEAR", 102, "Old fixed finding", false),
          ],
          initialReviews: [
            OURS(31),
            {
              id: 32,
              state: "CHANGES_REQUESTED",
              body: `A person quoting ${REVIEW_MARKS[0]}`,
              user: { login: "bob", type: "User" },
            },
          ],
        });
        const f1 = finding("f1", "New line finding one", "src/a.ts", 10, true);
        const f2 = finding("f2", "New line finding two", "src/b.ts", 20, true);
        const f3 = finding("f3", existing, "src/a.ts", 30, true);
        const { store, r, run } = yield* delivered(world, {
          kind: "reviewed",
          output: { summary: "Found three items.", findings: [f1, f2, f3] },
        });
        const woke = yield* wake(run, store);
        expect(world.seen).toEqual([
          "graphql pull",
          "graphql config",
          "graphql codeowners .github/CODEOWNERS",
          "graphql pull",
          "graphql config",
          "graphql thread comments",
          // Which of the PR's reviews are MergeLoop's own: the App's login, read once, for the
          // mention too.
          "GET /app",
          "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
          "GET /repos/o/r/pulls/7/files?per_page=1",
          "graphql unresolve T_EXIST",
          "POST /repos/o/r/pulls/7/comments/101/replies",
          "POST /repos/o/r/pulls/7/reviews",
          "POST /repos/o/r/pulls/7/comments/102/replies",
          "graphql resolve T_CLEAR",
          "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
          "PUT /repos/o/r/pulls/7/reviews/31/dismissals",
          "POST /repos/o/r/pulls/7/requested_reviewers",
          "graphql thread comments",
        ]);
        const bodyOf = (name: string) =>
          world.bodies.filter((b) => b.name === name).map((b) => b.body as Record<string, unknown>);
        const [review] = bodyOf("POST /repos/o/r/pulls/7/reviews");
        expect(review?.event).toBe("COMMENT");
        expect(review?.commit_id).toBe(HEAD);
        expect(
          ((review?.comments ?? []) as ReadonlyArray<{ path: string; line: number }>).map((c) => [
            c.path,
            c.line,
          ]),
        ).toEqual([
          ["src/a.ts", 10],
          ["src/b.ts", 20],
        ]);
        // No question offered to the agent, which nothing answers yet: the App is not named.
        expect(review?.body).not.toContain("@mergeloop");
        expect(review?.body).not.toContain("mergeloop[bot]");
        expect(review?.body).toContain(openedMark([0, 1]));
        expect(review?.body).toContain(postMark(r.id, 1));
        // The reply reopening the earlier thread, and the cleared thread's: each says something.
        for (const reply of [
          ...bodyOf("POST /repos/o/r/pulls/7/comments/101/replies"),
          ...bodyOf("POST /repos/o/r/pulls/7/comments/102/replies"),
        ])
          expect(String(reply.body).length).toBeGreaterThan(0);
        // The dismissal says why; the person's request for changes is left alone.
        const [dismissal] = bodyOf("PUT /repos/o/r/pulls/7/reviews/31/dismissals");
        expect(String(dismissal?.message).length).toBeGreaterThan(0);
        expect(world.reviews.find((x) => x.id === 32)?.state).toBe("CHANGES_REQUESTED");
        // The code owners of what it asks about, never the PR's author.
        expect(bodyOf("POST /repos/o/r/pulls/7/requested_reviewers")).toEqual([
          { reviewers: ["carol", "dave"], team_reviewers: ["core"] },
        ]);
        expect(woke.next).toEqual(Option.none());
        expect(yield* store.postsDue).toEqual([]);
        const saved = Option.getOrThrow(yield* store.review(r.id));
        expect(saved.findings.map((f) => [f.finding.id, f.threaded])).toEqual([
          ["f1", true],
          ["f2", true],
          ["f3", true],
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "its review's write lost after GitHub took it: found by its mark, never sent again",
    () =>
      Effect.gen(function* () {
        const world = makeWorld({
          loseFirstReviewPost: true,
          codeowners: "src/a.ts @carol\n",
          initialReviews: [OURS(31)],
        });
        const f1 = finding("f1", "New asked one", "src/a.ts", 10, true);
        const { store, r, run } = yield* delivered(world, {
          kind: "reviewed",
          output: { summary: "One item.", findings: [f1] },
        });
        const lost = yield* wake(run, store);
        expect(lost.passes[0]?.posts.map((p) => p.kind)).toEqual(["left owed"]);
        expect((yield* store.postsDue).map((p) => p.triedAt)).toEqual([2_000 - 1_000]);
        yield* TestClock.adjust(61_000);
        world.seen.length = 0;
        const again = yield* wake(run, store);
        // Found on GitHub by its mark: not sent again; what followed it done, and settled.
        expect(world.seen.filter((s) => s === "POST /repos/o/r/pulls/7/reviews")).toEqual([]);
        expect(world.seen).toContain("PUT /repos/o/r/pulls/7/reviews/31/dismissals");
        expect(world.seen).toContain("POST /repos/o/r/pulls/7/requested_reviewers");
        expect(again.passes[0]?.posts.map((p) => p.kind)).toEqual(["posted"]);
        expect(again.next).toEqual(Option.none());
        expect(yield* store.postsDue).toEqual([]);
        expect(Option.getOrThrow(yield* store.review(r.id)).findings[0]?.threaded).toBe(true);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a review naming hundreds of owners: fifteen asked in one request, the post settled within one wake's request budget",
    () =>
      Effect.gen(function* () {
        const owners = Array.from({ length: 390 }, (_, n) => `@owner${n}`).join(" ");
        const world = makeWorld({ codeowners: `src/a.ts ${owners}\n` });
        const f1 = finding("f1", "Needs an owner", "src/a.ts", 10, true);
        const { store, run } = yield* delivered(world, {
          kind: "reviewed",
          output: { summary: "One item.", findings: [f1] },
        });
        world.seen.length = 0;
        const budget = { count: 0, limit: 400 };
        const woke = yield* wake(run, store).pipe(Effect.provideService(RequestCount, budget));
        const asks = world.seen.filter((n) => n === "POST /repos/o/r/pulls/7/requested_reviewers");
        expect(asks).toHaveLength(1);
        expect(yield* store.postsDue).toEqual([]);
        expect(woke.passes.every((p) => p.limited === undefined)).toBe(true);
        // Every request this wake sent, counted on its budget: far within it.
        expect(budget.count).toBe(world.seen.length);
        expect(budget.count).toBeLessThan(40);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("an incremental review reads the files changed since the head it approved", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const store = yield* Store.ReviewStore;
      yield* store.startReview(PR, HEAD, "main", Option.none(), Option.some(OLD_HEAD), 0);
      yield* wake(yield* makeRun(world), store);
      expect(world.seen).toContain(`GET /repos/o/r/compare/${OLD_HEAD}...${HEAD}`);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("its PR's read failing at every try: ended failed by its worker, said on the PR", () =>
    Effect.gen(function* () {
      const world = makeWorld({ fail403On: new Set(["graphql pull"]) });
      const store = yield* Store.ReviewStore;
      const repoStore = yield* Store.RepoStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), 0);
      const run = yield* makeRun(world);
      for (let i = 0; i < 3; i++) {
        yield* wake(run, store);
        yield* TestClock.adjust(61_000);
      }
      const ended = Option.getOrThrow(yield* store.review(r.id));
      expect([ended.status, ended.attempts]).toEqual(["failed", 2]);
      expect((yield* repoStore.events(Option.some(PR), 10)).map((e) => e.kind)).toEqual([
        "review-failed",
      ]);
      // Never a post: the worker's own failed end owes none.
      expect(yield* store.postsDue).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a run that cannot start, after its attempts: ended failed, said on the PR", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const store = yield* Store.ReviewStore;
      const repoStore = yield* Store.RepoStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), 0);
      const run = yield* makeRun(world, { start: "for now" });
      for (let i = 0; i < 3; i++) {
        yield* wake(run, store);
        yield* TestClock.adjust(61_000);
      }
      const ended = Option.getOrThrow(yield* store.review(r.id));
      expect(ended.status).toBe("failed");
      expect((yield* repoStore.events(Option.some(PR), 10)).map((e) => e.kind)).toEqual([
        "review-failed",
      ]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a rate limit, a spent budget or a failure at each stage", () => {
  /** The wake stopped at the limit: one pass, its time the limit's. */
  const stoppedAt = (
    woke: {
      passes: ReadonlyArray<{ limited?: Option.Option<number> }>;
      next: Option.Option<number>;
    },
    until: Option.Option<number>,
  ) => {
    expect(woke.passes).toHaveLength(1);
    expect(woke.passes[0]?.limited).toEqual(until);
    expect(woke.next).toEqual(Option.isSome(until) ? until : woke.next);
  };

  it.effect("on the start's read: the pass stops, nothing spent", () =>
    Effect.gen(function* () {
      const world = makeWorld({ limitOn: new Set(["graphql pull"]) });
      const started: Array<string> = [];
      const store = yield* Store.ReviewStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), 0);
      stoppedAt(
        yield* wake(yield* makeRun(world, { started }), store),
        Option.some(MAX_RATE_LIMIT_SECS * 1000),
      );
      expect(world.seen).toEqual(["graphql pull"]);
      expect(started).toEqual([]);
      const back = Option.getOrThrow(yield* store.review(r.id));
      expect([back.status, back.attempts]).toEqual(["pending", 0]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("on the conclusion's read: its end stays due, nothing kept", () =>
    Effect.gen(function* () {
      const world = makeWorld({ limitOn: new Set(["graphql pull"]) });
      const { store, r, run } = yield* delivered(world, { kind: "failed", why: "x" });
      stoppedAt(yield* wake(run, store), Option.some(LIMIT_UNTIL));
      expect(world.seen).toEqual(["graphql pull"]);
      expect((yield* store.endsDue(10_000)).map((e) => [e.review, e.wait])).toEqual([
        [r.id, Option.none()],
      ]);
    }).pipe(Effect.provide(stores)),
  );

  for (const [label, target, nth] of [
    ["the App's login, read for the mention", "GET /app", undefined],
    ["the review's write", "POST /repos/o/r/pulls/7/reviews", undefined],
    ["a reply", "POST /repos/o/r/pulls/7/comments/101/replies", undefined],
    ["a thread resolved", "graphql resolve T_CLEAR", undefined],
    ["reviewers asked", "POST /repos/o/r/pulls/7/requested_reviewers", undefined],
    ["the dismissal's listing", "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1", 2],
    ["the dismissal's write", "PUT /repos/o/r/pulls/7/reviews/31/dismissals", undefined],
  ] as const)
    it.effect(`on ${label}: the pass stops, the post owed, no failed try kept`, () =>
      Effect.gen(function* () {
        const world = makeWorld({
          ...(nth === undefined
            ? { limitOn: new Set([target]) }
            : { limitNth: new Map([[target, nth]]) }),
          codeowners: "src/a.ts @carol\n",
          initialThreads: [
            THREAD("T_EXIST", 101, "Existing asked finding", false),
            THREAD("T_CLEAR", 102, "Cleared finding", false),
          ],
          initialReviews: [OURS(31)],
        });
        const f1 = finding("f1", "Existing asked finding", "src/a.ts", 10, true);
        const { store, r, run } = yield* delivered(world, {
          kind: "reviewed",
          output: { summary: "S.", findings: [f1] },
        });
        stoppedAt(yield* wake(run, store), Option.some(LIMIT_UNTIL));
        expect(world.seen.at(-1)).toBe(target);
        expect((yield* store.postsDue).map((p) => [p.review, p.triedAt])).toEqual([
          [r.id, undefined],
        ]);
      }).pipe(Effect.provide(stores)),
    );

  it.effect(
    "on the App's login where only the mention reads it: the pass stops, the post owed",
    () =>
      Effect.gen(function* () {
        // No review of MergeLoop's on the PR: its reviews' read needs no login; the mention does.
        const world = makeWorld({ limitOn: new Set(["GET /app"]) });
        const f1 = finding("f1", "Asked", "src/a.ts", 10, true);
        const { store, r, run } = yield* delivered(world, {
          kind: "reviewed",
          output: { summary: "S.", findings: [f1] },
        });
        stoppedAt(yield* wake(run, store), Option.some(LIMIT_UNTIL));
        expect(world.seen.slice(-3)).toEqual([
          "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
          "GET /repos/o/r/pulls/7/files?per_page=1",
          "GET /app",
        ]);
        expect((yield* store.postsDue).map((p) => [p.review, p.triedAt])).toEqual([
          [r.id, undefined],
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("the calls' budget spent on the App's login: the pass stops, no time told", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const f1 = finding("f1", "Asked", "src/a.ts", 10, true);
      const { store, r, run } = yield* delivered(world, {
        kind: "reviewed",
        output: { summary: "S.", findings: [f1] },
      });
      // The budget holds every request before the App's login, and not the login.
      const LOGIN_AT = 10;
      world.seen.length = 0;
      const budget = { count: 0, limit: LOGIN_AT };
      const woke = yield* wake(run, store).pipe(Effect.provideService(RequestCount, budget));
      expect(world.seen).toHaveLength(LOGIN_AT);
      expect(world.seen.at(-1)).toBe("GET /repos/o/r/pulls/7/files?per_page=1");
      expect(world.seen).not.toContain("GET /app");
      expect(budget.count).toBe(LOGIN_AT);
      expect(woke.passes).toHaveLength(1);
      expect(woke.passes[0]?.limited).toEqual(Option.none());
      expect((yield* store.postsDue).map((p) => [p.review, p.triedAt])).toEqual([
        [r.id, undefined],
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "the App's login failing: a post owed stays owed, its try kept; with none, nothing",
    () =>
      Effect.gen(function* () {
        const world = makeWorld({ fail403On: new Set(["GET /app"]) });
        const f1 = finding("f1", "Asked", "src/a.ts", 10, true);
        const { store, r, run } = yield* delivered(world, {
          kind: "reviewed",
          output: { summary: "S.", findings: [f1] },
        });
        const woke = yield* wake(run, store);
        expect(woke.passes[0]?.posts.map((p) => p.kind)).toEqual(["left owed"]);
        expect((yield* store.postsDue).map((p) => [p.review, p.triedAt])).toEqual([[r.id, 1_000]]);
        // No post owed: the login is never read, and a review is started as ever.
        const quiet = makeWorld({ fail403On: new Set(["GET /app"]) });
        const started: Array<string> = [];
        const fresh = yield* store.startReview(
          8 as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          2_000,
        );
        void fresh;
        yield* store.postDone(r.id, 1, 2_001);
        yield* wake(yield* makeRun(quiet, { started }), store);
        expect(quiet.seen).not.toContain("GET /app");
      }).pipe(Effect.provide(stores)),
  );
});

describe("people's replies in the review's threads, through the review's run", () => {
  it.effect(
    "the App's mention and the PR's author as GitHub reads them, and who may write asked once a wake",
    () =>
      Effect.gen(function* () {
        const world = makeWorld({ writers: ["maint", "ada"], author: "ada" });
        const f1 = finding("f1", "Is this the right timeout", "src/a.ts", 10, true);
        const { store, run } = yield* delivered(world, {
          kind: "reviewed",
          output: { summary: "One to ask about.", findings: [f1] },
        });
        yield* wake(run, store);
        const latest = () => Effect.map(store.latestReview(PR), (r) => Option.getOrThrow(r).status);
        expect(yield* latest()).toBe("asks");
        const thread = world.threads[0];
        if (thread === undefined) return yield* Effect.die("no thread posted");
        const heard = yield* Store.Heard;
        const said = (body: string, login: string) =>
          thread.rest.push({
            databaseId: 700 + thread.rest.length,
            body,
            author: { __typename: "User", login },
          });
        const permissions = () => world.seen.filter((s) => s.includes("/collaborators/"));
        // A maintainer asks the App in the thread: a question, no answer.
        said("@mergeloop why this value?", "maint");
        yield* heard.keep("d1", [{ kind: "thread", pr: PR, by: "maint" }], 2_000);
        const asked = yield* run(2_000);
        expect(asked.replies).toEqual([{ kind: "unanswered", pr: PR }]);
        // The PR's author asks the change of themselves: theirs to make, no answer.
        said("I'll change it", "ada");
        yield* heard.keep("d2", [{ kind: "thread", pr: PR, by: "maint" }], 3_000);
        const own = yield* run(3_000);
        expect(own.replies).toEqual([{ kind: "unanswered", pr: PR }]);
        expect(yield* latest()).toBe("asks");
        // The maintainer asked of GitHub once in the wake, the author never.
        expect(permissions()).toEqual(["GET /repos/o/r/collaborators/maint/permission"]);
      }).pipe(Effect.provide(stores)),
  );
});

/** Runs `effect` to its end, letting the transport's retry waits pass. */
const passingTime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    for (let i = 0; i < 40; i++) {
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
      yield* TestClock.adjust("1 second");
    }
    return yield* Fiber.join(fiber);
  });

describe("an earlier review's thread, reused by the review's post", () => {
  it.effect(
    "answers nothing until the post marks its finding threaded; then a resolve made since answers it",
    () =>
      Effect.gen(function* () {
        const title = "Is this the right timeout";
        const failing = new Set(["graphql unresolve T_OLD"]);
        const world = makeWorld({
          writers: ["maint"],
          fail500On: failing,
          initialThreads: [{ ...THREAD("T_OLD", 101, title, true), resolvedBy: "maint" }],
        });
        const { store, run } = yield* delivered(world, {
          kind: "reviewed",
          output: {
            summary: "One to ask about.",
            findings: [finding("f1", title, "src/a.ts", 10, true)],
          },
        });
        const heard = yield* Store.Heard;
        const latest = () => Effect.map(store.latestReview(PR), (r) => Option.getOrThrow(r));
        // Concluded; its post cannot reopen the old thread, so it is still owed.
        yield* passingTime(wake(run, store));
        expect((yield* latest()).status).toBe("asks");
        expect((yield* latest()).findings.map((f) => f.threaded)).toEqual([false]);
        expect((yield* store.postsDue).length).toBe(1);
        // A maintainer's word comes while the post is owed: the old resolve answers nothing.
        yield* heard.keep("d1", [{ kind: "thread", pr: PR, by: "maint" }], 2_000);
        const owed = yield* run(2_000);
        expect(owed.replies).toEqual([{ kind: "unanswered", pr: PR }]);
        expect((yield* latest()).status).toBe("asks");
        // The post goes: the thread reopened, its finding threaded.
        failing.clear();
        yield* TestClock.adjust(10 * POST_RETRY_MS);
        yield* wake(run, store);
        const thread = world.threads.find((t) => t.id === "T_OLD");
        expect([thread?.isResolved, (yield* latest()).findings.map((f) => f.threaded)]).toEqual([
          false,
          [true],
        ]);
        // Resolved since: answered.
        if (thread !== undefined) thread.isResolved = true;
        yield* heard.keep("d2", [{ kind: "thread", pr: PR, by: "maint" }], 10_000_000);
        const answered = yield* run(10_000_000);
        expect(answered.replies).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
        expect(Option.getOrUndefined((yield* latest()).answeredBy)).toBe("maint");
      }).pipe(Effect.provide(stores)),
  );
});

/**
 * The statements one pass makes on a repo with nothing to do, as it made them before questions
 * were taken: the ends due, what is owed, the PRs replied on, the review's claim.
 */
const IDLE_PASS_STATEMENTS = 4;
/** Those of a pass over a review approved on its PR, its post sent: questions on it change none. */
const APPROVED_PASS_STATEMENTS = 4;

describe("a pass's reads where no question can be taken", () => {
  /** The statements `effect` makes, and its answer. */
  const counted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      let n = 0;
      const out = yield* effect.pipe(
        Effect.provideService(Statement.CurrentTransformer, (st) =>
          Effect.sync(() => {
            n += 1;
            return st;
          }),
        ),
      );
      return { n, out };
    });

  /** A review of PR 7 its post sent, approved on the PR; asked about first where `asked`. */
  const approved = (asked: boolean) =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), 0);
      const c = Option.getOrThrow(yield* store.claimReview(0, 1));
      const f = { ...finding("f1", "Is this the right timeout", "src/a.ts", 10, true) };
      const judged = Schema.decodeUnknownSync(Review.Judged)({
        ...Schema.encodeSync(Review.Finding)(f),
        sent_back: false,
        asked: true,
        threaded: true,
        bar: 50,
      });
      const done = {
        status: "asks" as const,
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
        2,
      );
      yield* (yield* SqlClient.SqlClient)`UPDATE reviews SET post_due = 0 WHERE id = ${c.id}`;
      if (asked)
        yield* store.askQuestion(c.id, "f1", "@mergeloop why?", "maint", 3, {
          perFinding: 3,
          perReview: 10,
          perDay: 50,
        });
      const none = { answers: new Map(), by: "maint", note: "", status: "approved" } as const;
      yield* store.answerReview(c.id, none, 4);
    });

  it.effect("are main's on an idle repo, and as many with a question no take can claim", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const run = yield* makeRun(world);
      const idle = yield* counted(run(1_000));
      expect(idle.out.question).toEqual({ kind: "none" });
      expect([idle.n, world.calls.length]).toEqual([IDLE_PASS_STATEMENTS, 0]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("takes a question open on a review that asks, where no review is there to take", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      yield* approved(true);
      // Asking still: the PR not yet approved.
      yield* (yield* SqlClient.SqlClient)`UPDATE reviews SET status = 'asks', answered_by = NULL`;
      const world = makeWorld();
      const answers: Array<QuestionAsk> = [];
      const run = yield* makeRun(world, { answers });
      const pass = yield* counted(run(1_000));
      expect(pass.out.question).toMatchObject({ kind: "started", question: "q1" });
      expect(answers.map((a) => [a.pr, a.question, a.head, a.text, a.sentBack])).toEqual([
        [PR, "q1", HEAD, "@mergeloop why?", false],
      ]);
      expect((yield* store.attemptsAwaiting(1)).map((a) => a.attempt.kind)).toEqual(["answer"]);
    }).pipe(Effect.provide(stores)),
  );

  for (const asked of [false, true])
    it.effect(`reads as much on an approved review ${asked ? "with" : "without"} a question`, () =>
      Effect.gen(function* () {
        yield* approved(asked);
        const world = makeWorld();
        const run = yield* makeRun(world);
        const pass = yield* counted(run(1_000));
        expect(pass.out.question).toEqual({ kind: "none" });
        expect([pass.n, world.calls.length]).toEqual([APPROVED_PASS_STATEMENTS, 0]);
        expect(yield* (yield* Store.ReviewStore).dueAt(LEASE_MS)).toEqual(Option.none());
      }).pipe(Effect.provide(stores)),
    );
});

describe("a question for the agent, with the agent not answering questions", () => {
  /** A review of PR 7 concluded on `findings` and posted, its threads `T_<id>`, the agent answering. */
  const answering = (
    found: ReadonlyArray<ReturnType<typeof finding>>,
    o: {
      answers?: Array<QuestionAsk>;
      claims?: Array<number>;
      kept?: Array<string>;
      refuses?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      const world = makeWorld({
        writers: ["maint"],
        initialThreads: found.map((f, i) => THREAD(`T_${f.id}`, 101 + i, f.title, false)),
      });
      const done = yield* delivered(
        world,
        { kind: "reviewed", output: { summary: "To ask about.", findings: [...found] } },
        { agentAnswers: true, ...o },
      );
      yield* passingTime(wake(done.run, done.store));
      /** Writer `by` says `body` last in finding `id`'s thread. */
      const says = (id: string, body: string, by = "maint") =>
        world.threads
          .find((t) => t.id === `T_${id}`)
          ?.rest.push({
            databaseId: 900 + body.length,
            body,
            author: { __typename: "User", login: by },
          });
      return { ...done, world, says };
    });

  it.effect("is taken in the pass that kept it, though the replies also nudged someone", () =>
    Effect.gen(function* () {
      const answers: Array<QuestionAsk> = [];
      const { store, r, run, says } = yield* answering(
        [finding("f1", "Is this the right timeout", "src/a.ts", 10, true)],
        { answers },
      );
      says("f1", "@mergeloop is it, for a slow runner?");
      // A comment on the PR that answers nothing, and the thread's reply, heard together.
      yield* (yield* Store.Heard).keep(
        "d1",
        [
          { kind: "said", pr: PR, by: "bob" },
          { kind: "thread", pr: PR, by: "maint" },
        ],
        2_000,
      );
      const out = yield* run(2_000);
      expect(out.replies).toEqual([{ kind: "nudged", pr: PR }]);
      expect(Option.getOrThrow(yield* store.review(r.id)).questions).toHaveLength(1);
      expect(out.question).toMatchObject({ kind: "started", question: "q1" });
      expect(answers).toHaveLength(1);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is taken in the pass that kept it, though the same threads settled the review", () =>
    Effect.gen(function* () {
      const answers: Array<QuestionAsk> = [];
      const { store, r, run, world, says } = yield* answering(
        [
          finding("f1", "Is this the right timeout", "src/a.ts", 10, true),
          finding("f2", "Null dereference on empty queue", "src/a.ts", 20, false),
        ],
        { answers },
      );
      const before = Option.getOrThrow(yield* store.review(r.id));
      expect([before.status, before.findings.map((f) => [f.asked, f.sent_back])]).toEqual([
        "asks",
        [
          [true, false],
          [false, true],
        ],
      ]);
      // The ask resolved as fine, and a question about the finding sent back, in one read.
      const ask = world.threads.find((t) => t.id === "T_f1");
      if (ask !== undefined) {
        ask.isResolved = true;
        ask.resolvedBy = "maint";
      }
      says("f2", "@mergeloop can this ever be empty here?");
      yield* (yield* Store.Heard).keep("d1", [{ kind: "thread", pr: PR, by: "maint" }], 2_000);
      const out = yield* run(2_000);
      expect(out.replies).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
      expect(Option.getOrThrow(yield* store.review(r.id)).questions).toHaveLength(1);
      expect(out.question).toMatchObject({ kind: "started", question: "q1" });
      expect(answers).toHaveLength(1);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "makes no take in a pass whose replies kept no question: none asked, or one over its limit",
    () =>
      Effect.gen(function* () {
        const claims: Array<number> = [];
        const kept: Array<string> = [];
        const { store, r, run, says } = yield* answering(
          [
            finding("f1", "Is this the right timeout", "src/a.ts", 10, true),
            finding("f2", "Is this the right limit", "src/a.ts", 20, true),
          ],
          { claims, kept },
        );
        // A writer's word on one ask, no question: the review still waits on the other.
        says("f1", "I will look at it");
        yield* (yield* Store.Heard).keep("d1", [{ kind: "thread", pr: PR, by: "maint" }], 2_000);
        const plain = yield* run(2_000);
        expect([plain.replies, plain.question, claims]).toEqual([
          [{ kind: "unanswered", pr: PR }],
          { kind: "none" },
          [],
        ]);
        // The day's answers used up: a question is over its limit, and kept by no one.
        const sql = yield* SqlClient.SqlClient;
        for (let n = 1; n <= QUESTION_LIMITS.perDay; n++)
          yield* sql`INSERT INTO review_attempts
            (review, kind, question, attempt, awaited_at, concluded_at)
          VALUES (${r.id}, 'answer', 'q9', ${n}, 2_500, 2_500)`;
        says("f2", "@mergeloop which limit?");
        yield* (yield* Store.Heard).keep("d2", [{ kind: "thread", pr: PR, by: "maint" }], 3_000);
        const over = yield* run(3_000);
        expect([over.replies, over.question, claims, kept]).toEqual([
          [{ kind: "unanswered", pr: PR }],
          { kind: "none" },
          [],
          ["over"],
        ]);
        expect(Option.getOrThrow(yield* store.review(r.id)).questions).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("makes no take the pass after one that kept a question and answered it", () =>
    Effect.gen(function* () {
      const claims: Array<number> = [];
      const { store, r, run, says } = yield* answering(
        [finding("f1", "Is this the right timeout", "src/a.ts", 10, true)],
        { claims, refuses: true },
      );
      says("f1", "@mergeloop is it, for a slow runner?");
      yield* (yield* Store.Heard).keep("d1", [{ kind: "thread", pr: PR, by: "maint" }], 2_000);
      // Kept and taken: the runner refuses it, so it is answered with why.
      expect((yield* run(2_000)).question).toMatchObject({ kind: "errored", why: "not taken" });
      expect(claims).toHaveLength(1);
      // The next pass keeps none, and none is open: no take.
      const next = yield* run(3_000);
      expect([next.question, claims.length]).toEqual([{ kind: "none" }, 1]);
      expect(Option.getOrThrow(yield* store.review(r.id)).questions.map((q) => q.error)).toEqual([
        Option.some("not taken"),
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("with the agent answering, is heard and taken in the same pass", () =>
    Effect.gen(function* () {
      const title = "Is this the right timeout";
      const world = makeWorld({
        writers: ["maint"],
        initialThreads: [THREAD("T_Q", 101, title, false)],
      });
      const answers: Array<QuestionAsk> = [];
      const { store, run } = yield* delivered(
        world,
        {
          kind: "reviewed",
          output: {
            summary: "One to ask about.",
            findings: [finding("f1", title, "src/a.ts", 10, true)],
          },
        },
        { agentAnswers: true, answers },
      );
      yield* passingTime(wake(run, store));
      world.threads
        .find((t) => t.id === "T_Q")
        ?.rest.push({
          databaseId: 900,
          body: "@mergeloop is it, for a slow runner?",
          author: { __typename: "User", login: "maint" },
        });
      yield* (yield* Store.Heard).keep("d1", [{ kind: "thread", pr: PR, by: "maint" }], 2_000);
      const out = yield* run(2_000);
      expect(out.replies).toEqual([{ kind: "asked", pr: PR, questions: 1 }]);
      expect(out.question).toMatchObject({ kind: "started", question: "q1" });
      expect(answers.map((a) => a.text)).toEqual(["@mergeloop is it, for a slow runner?"]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is kept nowhere: a writer's mention of the App in a thread answers nothing", () =>
    Effect.gen(function* () {
      const title = "Is this the right timeout";
      const world = makeWorld({
        writers: ["maint"],
        initialThreads: [THREAD("T_Q", 101, title, false)],
      });
      const { store, run } = yield* delivered(world, {
        kind: "reviewed",
        output: {
          summary: "One to ask about.",
          findings: [finding("f1", title, "src/a.ts", 10, true)],
        },
      });
      yield* passingTime(wake(run, store));
      const latest = Option.getOrThrow(yield* store.latestReview(PR));
      expect([latest.status, latest.findings.map((f) => f.threaded)]).toEqual(["asks", [true]]);
      // A maintainer asks the agent in the finding's thread.
      world.threads
        .find((t) => t.id === "T_Q")
        ?.rest.push({
          databaseId: 900,
          body: "@mergeloop is it, for a slow runner?",
          author: { __typename: "User", login: "maint" },
        });
      yield* (yield* Store.Heard).keep("d1", [{ kind: "thread", pr: PR, by: "maint" }], 2_000);
      const out = yield* run(2_000);
      expect(out.replies).toEqual([{ kind: "unanswered", pr: PR }]);
      expect(Option.getOrThrow(yield* store.latestReview(PR)).questions).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a thread counts as the review's only where the App wrote its first comment", () => {
  it.effect(
    "a person's thread carrying a finding's mark answers nothing, resolved or replied in",
    () =>
      Effect.gen(function* () {
        const title = "Is this the right timeout";
        const world = makeWorld({ writers: ["maint"] });
        const { store, run } = yield* delivered(world, {
          kind: "reviewed",
          output: {
            summary: "One to ask about.",
            findings: [finding("f1", title, "src/a.ts", 10, true)],
          },
        });
        yield* wake(run, store);
        const ours = world.threads[0];
        if (ours === undefined) return yield* Effect.die("no thread posted");
        const theirs = (id: string, isResolved: boolean, reply?: string) => ({
          ...THREAD(id, 300 + world.threads.length, title, isResolved),
          first: {
            ...THREAD(id, 300 + world.threads.length, title, isResolved).first,
            author: { __typename: "User", login: "eve" },
          },
          resolvedBy: "maint",
          rest:
            reply === undefined
              ? []
              : [
                  {
                    databaseId: 400 + world.threads.length,
                    body: reply,
                    author: { __typename: "User", login: "maint" },
                  },
                ],
        });
        // Before ours, as GitHub lists the older first.
        world.threads.unshift(theirs("T_EVE_1", true), theirs("T_EVE_2", false, "looks good"));
        const heard = yield* Store.Heard;
        yield* heard.keep("d1", [{ kind: "thread", pr: PR, by: "maint" }], 2_000);
        const out = yield* run(2_000);
        expect(out.replies).toEqual([{ kind: "unanswered", pr: PR }]);
        const latest = Option.getOrThrow(yield* store.latestReview(PR));
        expect([latest.status, Option.getOrUndefined(latest.answeredBy)]).toEqual([
          "asks",
          undefined,
        ]);
        // Ours resolved by the maintainer: answered.
        ours.isResolved = true;
        ours.resolvedBy = "maint";
        yield* heard.keep("d2", [{ kind: "thread", pr: PR, by: "maint" }], 3_000);
        expect((yield* run(3_000)).replies).toEqual([
          { kind: "answered", pr: PR, status: "approved" },
        ]);
      }).pipe(Effect.provide(stores)),
  );
});

describe("a reply answers only a review that asked before it was given", () => {
  it.effect(
    "an approval kept across an author's retry that failed again: heard before the review's latest end, it answers nothing",
    () =>
      Effect.gen(function* () {
        const world = makeWorld({ writers: ["maint"] });
        const { store, r, run } = yield* delivered(world, {
          kind: "failed",
          why: "the run failed",
        });
        yield* wake(run, store);
        const latest = () => Effect.map(store.review(r.id), Option.getOrThrow);
        expect((yield* latest()).status).toBe("failed");
        const heard = yield* Store.Heard;
        const repo = yield* Store.RepoStore;
        yield* heard.keep("d1", [{ kind: "approved", pr: PR, by: "maint", commit: HEAD }], 2_000);
        // The author's retry, its run failed again, said at its own end.
        expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 3, 3_000)).toBe(true);
        const claimed = Option.getOrThrow(yield* store.claimReview(LEASE_MS, 4_000));
        const failed: Store.ReviewDone = {
          status: "failed",
          error: Option.some("the run failed again"),
          refused: false,
          ranOut: Option.none(),
          summary: "",
          findings: [],
          asked: [],
        };
        expect(
          yield* Store.finishReviewSaying(store, repo)(
            r.id,
            claimed.claim,
            failed,
            5_000,
            endSaid(claimed, ["review-failed", "the agent's review failed"]),
          ),
        ).toBe(true);
        const out = yield* run(6_000);
        expect(out.replies).toEqual([{ kind: "dropped", pr: PR, why: "heard before it asked" }]);
        expect([
          (yield* latest()).status,
          Option.getOrUndefined((yield* latest()).answeredBy),
        ]).toEqual(["failed", undefined]);
        expect(yield* heard.replied(10)).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );
});

describe("a review of the PR answers only as it stands on GitHub", () => {
  it.effect(
    "an approval since followed by a request for changes answers nothing; one standing answers",
    () =>
      Effect.gen(function* () {
        const world = makeWorld({ writers: ["maint"] });
        const { store, r, run } = yield* delivered(world, {
          kind: "failed",
          why: "the run failed",
        });
        yield* wake(run, store);
        const heard = yield* Store.Heard;
        const latest = () => Effect.map(store.review(r.id), Option.getOrThrow);
        const approval = { kind: "approved", pr: PR, by: "maint", commit: HEAD } as const;
        // GitHub has their request for changes since.
        world.opinions.push({ state: "CHANGES_REQUESTED", login: "maint", commit: HEAD });
        yield* heard.keep("d1", [approval], 2_000);
        expect((yield* run(2_000)).replies).toEqual([
          { kind: "dropped", pr: PR, why: "no longer stands" },
        ]);
        expect((yield* latest()).status).toBe("failed");
        // Approved, but of another commit than the one reviewed: it does not stand.
        world.opinions.splice(0, 1, { state: "APPROVED", login: "maint", commit: "c".repeat(40) });
        yield* heard.keep("d1b", [approval], 2_500);
        expect((yield* run(2_500)).replies).toEqual([
          { kind: "dropped", pr: PR, why: "no longer stands" },
        ]);
        // Approved again, standing: it answers.
        world.opinions.splice(0, 1, { state: "APPROVED", login: "Maint", commit: HEAD });
        yield* heard.keep("d2", [approval], 3_000);
        expect((yield* run(3_000)).replies).toEqual([
          { kind: "answered", pr: PR, status: "approved" },
        ]);
        expect(Option.getOrUndefined((yield* latest()).answeredBy)).toBe("maint");
      }).pipe(Effect.provide(stores)),
  );
});

describe("a reply whose comment GitHub refuses for good", () => {
  it.effect(
    "is tried at each wake until a day on, when the wake drops it: nothing more asked of GitHub",
    () =>
      Effect.gen(function* () {
        const refused = new Set(["POST /repos/o/r/issues/7/comments"]);
        const world = makeWorld({ writers: ["maint"], fail403On: refused });
        const { store, run } = yield* delivered(world, { kind: "failed", why: "the run failed" });
        yield* wake(run, store);
        const heard = yield* Store.Heard;
        yield* heard.keep("d1", [{ kind: "said", pr: PR, by: "cy" }], 2_000);
        // Refused: the PR is not told, the reply kept, tried again a minute on.
        expect((yield* run(2_000)).replies).toEqual([
          { kind: "failed", pr: PR, next: 2_000 + RETRY_AFTER_MS },
        ]);
        expect(yield* heard.replied(10)).toEqual([PR]);
        expect(world.issueComments).toEqual([]);
        // A wake a day on: dropped before anything is read of the PR.
        const later = yield* makeRun(world);
        const seen = world.seen.length;
        expect((yield* later(2_000 + DAY)).replies).toEqual([]);
        expect(yield* heard.replied(10)).toEqual([]);
        expect(world.seen.slice(seen).some((s) => s.includes("/issues/7/comments"))).toBe(false);
      }).pipe(Effect.provide(stores)),
  );
});

describe("a standing review counts only from a person", () => {
  it.effect(
    "an App's review under a person's login neither answers for them nor hides their own",
    () =>
      Effect.gen(function* () {
        const world = makeWorld({ writers: ["maint"] });
        const { store, r, run } = yield* delivered(world, {
          kind: "failed",
          why: "the run failed",
        });
        yield* wake(run, store);
        const heard = yield* Store.Heard;
        const latest = () => Effect.map(store.review(r.id), Option.getOrThrow);
        const approval = { kind: "approved", pr: PR, by: "maint", commit: HEAD } as const;
        // An App's approval listed first; the person's own review asks for changes.
        world.opinions.push(
          { state: "APPROVED", login: "maint", commit: HEAD, type: "Bot" },
          { state: "CHANGES_REQUESTED", login: "maint", commit: HEAD },
        );
        yield* heard.keep("d1", [approval], 2_000);
        expect((yield* run(2_000)).replies).toEqual([
          { kind: "dropped", pr: PR, why: "no longer stands" },
        ]);
        expect((yield* latest()).status).toBe("failed");
        // An App's request for changes listed first; the person's own review approves.
        world.opinions.splice(
          0,
          2,
          { state: "CHANGES_REQUESTED", login: "maint", commit: HEAD, type: "Bot" },
          { state: "APPROVED", login: "maint", commit: HEAD },
        );
        yield* heard.keep("d2", [approval], 3_000);
        expect((yield* run(3_000)).replies).toEqual([
          { kind: "answered", pr: PR, status: "approved" },
        ]);
      }).pipe(Effect.provide(stores)),
  );
});

describe("an answer's reply, in the wake's posts", () => {
  it.effect(
    "goes out in its finding's thread, which it resolves where it withdrew the finding",
    () =>
      Effect.gen(function* () {
        const title = "Retry has no cap";
        const world = makeWorld({ initialThreads: [THREAD("T_F", 101, title, false)] });
        const store = yield* Store.ReviewStore;
        const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), 0);
        const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, 1));
        const sentBack = Schema.decodeUnknownSync(Review.Judged)({
          ...Schema.encodeSync(Review.Finding)(finding("f1", title, "src/a.ts", 10, false)),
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
          findings: [sentBack],
          asked: [],
        };
        yield* store.concludeReview(
          r.id,
          { kind: "claim", claim: c.claim },
          { kind: "done", done, settles: [] },
          2,
        );
        yield* store.postDone(r.id, 1, 3);
        const q = yield* store.addQuestion(r.id, "f1", "it is capped upstream", "ann", 4);
        const [taken] = Option.getOrThrow(yield* store.claimQuestion(LEASE_MS, 5));
        const at = { review: r.id, kind: "answer", question: q.id, attempt: taken.claim } as const;
        yield* store.attemptAwaited(at, 6);
        const text = "It is capped upstream.\nVERDICT: withdrawn";
        expect(
          (yield* store.answerDelivered(
            at,
            { kind: "answered", text, withdraws: Option.some("wrong") },
            7,
          )).kind,
        ).toBe("withdrew");
        yield* TestClock.adjust(1_000);
        yield* wake(yield* makeRun(world), store);
        expect(world.seen).toContain("POST /repos/o/r/pulls/7/comments/101/replies");
        expect(world.seen).toContain("graphql resolve T_F");
        expect((yield* store.owedDue).replies).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );
});
