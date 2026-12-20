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
  GitHubBudgetExceeded,
  MAX_RATE_LIMIT_SECS,
  RequestCount,
  Reviewing,
  Tokens,
} from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import * as Client from "../../github/src/Client.ts";
import { DEFAULT_BRANCH_FILE } from "../../github/src/files.ts";
import * as Q from "../../github/src/graphql/queries.ts";
import { THREAD_COMMENTS, THREADS } from "../../github/src/Reviewing.ts";
import { appLayer } from "../../github/test/support/app.ts";
import {
  answeredBy,
  type Call,
  INSTALLATION_TOKEN,
  repo,
  type Scripted,
} from "../../github/test/support/fake.ts";
import { keptOf } from "../src/Deliveries.ts";
import { REVIEW_MARKS } from "../src/Pass.ts";
import { openedMark, postMark } from "../src/Post.ts";
import { type RunOf, reviewRun } from "../src/Run.ts";
import { wake } from "../src/Wake.ts";
import { LEASE_MS } from "../src/Worker.ts";

const PR = 7 as PrNumber;
const OLD_HEAD = "a".repeat(40);
const HEAD = "b".repeat(40);
const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];
const LIMIT_RESET = 4102444800;
const limited: Scripted = [
  403,
  `x-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${LIMIT_RESET}\r\n`,
  "{}",
];

const finding = (id: string, title: string, file: string, line: number, needsHuman: boolean) =>
  Schema.decodeUnknownSync(Review.Finding)({
    id,
    kind: "other",
    title,
    file,
    line,
    confidence: 95,
    lean: "change",
    needs_human: needsHuman,
    finding: `bug for ${title}`,
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "fix it",
    evidence: needsHuman
      ? undefined
      : { command: "pnpm test", output: "FAIL", failed: true, files: [], patch: "" },
  });

const prNode = (head = HEAD, authorLogin = "ada") => ({
  number: 7,
  state: "OPEN",
  title: "t",
  body: "",
  isDraft: false,
  isCrossRepository: false,
  reviewDecision: null,
  baseRefName: "main",
  headRefName: "b7",
  headRefOid: head,
  labels: { nodes: [{ name: "mergeloop" }] },
  files: { nodes: [] },
  stack: null,
  url: "u",
  createdAt: "2026-10-01T00:00:00Z",
  additions: 10,
  deletions: 2,
  changedFiles: 2,
  author: { __typename: "User", login: authorLogin, avatarUrl: "" },
  latestOpinionatedReviews: { nodes: [] },
  reviewRequests: { nodes: [] },
  commits: { nodes: [] },
});

const named = (c: Call): string => {
  if (c.path !== "/graphql") return `${c.method} ${c.path}`;
  const parsed = JSON.parse(c.body);
  const q = (parsed.query as string).replace(" rateLimit { cost remaining resetAt } ", "");
  if (q === Q.PULL_REQUEST) return "graphql pull";
  if (q === Q.CONFIG_FILE) return "graphql config";
  if (q === THREADS) return "graphql threads";
  if (q === THREAD_COMMENTS) return "graphql thread comments";
  if (q === DEFAULT_BRANCH_FILE) return `graphql codeowners ${parsed.variables.path}`;
  if (q.includes("unresolveReviewThread")) return `graphql unresolve ${parsed.variables.id}`;
  if (q.includes("resolveReviewThread")) return `graphql resolve ${parsed.variables.id}`;
  return `graphql ${q.slice(0, 60)}`;
};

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

const makeWorld = (
  opts: {
    limitOn?: ReadonlySet<string>;
    limitNth?: ReadonlyMap<string, number>;
    fail500On?: ReadonlySet<string>;
    fail403On?: ReadonlySet<string>;
    loseFirstReviewPost?: boolean;
    codeowners?: string | null;
    author?: string;
    initialThreads?: Array<{
      id: string;
      isResolved: boolean;
      first: { databaseId: number; body: string; author: { __typename: string; login: string } };
      rest: Array<{
        databaseId: number;
        body: string;
        author: { __typename: string; login: string };
      }>;
    }>;
    initialReviews?: Array<{
      id: number;
      state: string;
      body: string;
      user: { login: string; type: string };
    }>;
    head?: string;
  } = {},
) => {
  const seen: Array<string> = [];
  const counts = new Map<string, number>();
  const bodies: Array<{ name: string; body: unknown }> = [];
  const threads = structuredClone(opts.initialThreads ?? []);
  const reviews = structuredClone(opts.initialReviews ?? []);
  let head = opts.head ?? HEAD;
  let nextCommentId = 500;
  let nextReviewId = 900;
  let lostOnce = false;
  const requested: Array<string> = [];

  const answer = (c: Call): Scripted => {
    const name = named(c);
    seen.push(name);
    const n = (counts.get(name) ?? 0) + 1;
    counts.set(name, n);
    if (c.body) {
      try {
        bodies.push({ name, body: JSON.parse(c.body) });
      } catch {
        bodies.push({ name, body: c.body });
      }
    }
    if (opts.limitOn?.has(name)) return limited;
    if (opts.limitNth?.get(name) === n) return limited;
    if (opts.fail500On?.has(name)) return [500, "", JSON.stringify({ message: "boom" })];
    if (opts.fail403On?.has(name)) return [403, "", JSON.stringify({ message: "Forbidden" })];

    if (name === "GET /app") return ok({ slug: "mergeloop" });
    if (name === "graphql pull")
      return ok({
        data: {
          repository: {
            pullRequest: prNode(head, opts.author ?? "ada"),
            defaultBranchRef: { name: "main", rules: { nodes: [] } },
            codeowners0: null,
            codeowners1: null,
            codeowners2: null,
          },
        },
      });
    if (name === "graphql config")
      return ok({
        data: {
          repository: {
            defaultBranchRef: { name: "main", target: { oid: "t", c0: null, c1: null } },
          },
        },
      });
    if (name === "graphql threads")
      return ok({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: threads.map((t) => ({
                  id: t.id,
                  isResolved: t.isResolved,
                  resolvedBy: null,
                  first: {
                    nodes: [
                      {
                        databaseId: t.first.databaseId,
                        body: t.first.body,
                        author: { login: t.first.author.login },
                      },
                    ],
                  },
                  last: {
                    nodes: [t.rest.at(-1) ?? t.first].map((x) => ({
                      databaseId: x.databaseId,
                      body: x.body,
                      author: { login: x.author.login },
                    })),
                  },
                })),
              },
            },
          },
        },
      });
    if (name === "graphql thread comments")
      return ok({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: threads.map((t) => ({
                  id: t.id,
                  isResolved: t.isResolved,
                  first: { nodes: [t.first] },
                  rest: { nodes: t.rest },
                })),
              },
            },
          },
        },
      });
    if (name.startsWith("graphql codeowners ")) {
      const p = name.slice("graphql codeowners ".length);
      const text = p === ".github/CODEOWNERS" ? (opts.codeowners ?? null) : null;
      return ok({
        data: {
          repository: {
            defaultBranchRef: {
              name: "main",
              target: { oid: "t", file: text === null ? null : { object: { text } } },
            },
          },
        },
      });
    }
    if (name === "GET /repos/o/r/git/ref/heads/main")
      return ok({ object: { sha: "0".repeat(40) } });
    if (name === "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1") return ok(reviews);
    if (name === "GET /repos/o/r/pulls/7/files?per_page=1") return ok([{ filename: "src/a.ts" }]);
    if (name.startsWith("POST /repos/o/r/pulls/7/comments/") && name.endsWith("/replies")) {
      const commentId = Number(c.path.split("/")[7]);
      const parsed = JSON.parse(c.body);
      const t = threads.find((x) => x.first.databaseId === commentId);
      if (t) {
        t.rest.push({
          databaseId: nextCommentId++,
          body: parsed.body,
          author: { __typename: "Bot", login: "mergeloop" },
        });
      }
      return ok({ id: nextCommentId });
    }
    if (name.startsWith("graphql unresolve ")) {
      const id = name.slice("graphql unresolve ".length);
      const t = threads.find((x) => x.id === id);
      if (t) t.isResolved = false;
      return ok({ data: { unresolveReviewThread: { thread: { id } } } });
    }
    if (name.startsWith("graphql resolve ")) {
      const id = name.slice("graphql resolve ".length);
      const t = threads.find((x) => x.id === id);
      if (t) t.isResolved = true;
      return ok({ data: { resolveReviewThread: { thread: { id } } } });
    }
    if (name === "POST /repos/o/r/pulls/7/reviews") {
      const parsed = JSON.parse(c.body);
      reviews.push({
        id: nextReviewId++,
        state: parsed.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED",
        body: parsed.body,
        user: { login: "mergeloop[bot]", type: "Bot" },
      });
      for (const cm of parsed.comments ?? []) {
        const cid = nextCommentId++;
        threads.push({
          id: `T_NEW_${cid}`,
          isResolved: false,
          first: {
            databaseId: cid,
            body: cm.body,
            author: { __typename: "Bot", login: "mergeloop" },
          },
          rest: [],
        });
      }
      if (opts.loseFirstReviewPost && !lostOnce) {
        lostOnce = true;
        return [502, "", JSON.stringify({ message: "Bad Gateway after accept" })];
      }
      return ok({ id: nextReviewId - 1 });
    }
    if (name.startsWith("PUT /repos/o/r/pulls/7/reviews/") && name.endsWith("/dismissals")) {
      const id = Number(c.path.split("/")[7]);
      const r = reviews.find((x) => x.id === id);
      if (r) r.state = "DISMISSED";
      return ok({ id, state: "DISMISSED" });
    }
    if (name === "POST /repos/o/r/pulls/7/requested_reviewers") {
      const parsed = JSON.parse(c.body) as {
        reviewers?: Array<string>;
        team_reviewers?: Array<string>;
      };
      const more = [...(parsed.reviewers ?? []), ...(parsed.team_reviewers ?? [])];
      if (requested.length + more.length > 15)
        return [422, "", JSON.stringify({ message: "too many reviewers" })];
      requested.push(...more);
      return ok({});
    }
    if (name.startsWith("GET /repos/o/r/compare/"))
      return ok({ files: [{ filename: "src/a.ts" }, { filename: "src/b.ts" }] });
    return [404, "", JSON.stringify({ message: `no answer for ${name}` })];
  };

  const { http, calls } = answeredBy(answer);
  return {
    http,
    calls,
    seen,
    bodies,
    threads,
    reviews,
    setHead: (h: string) => {
      head = h;
    },
  };
};

/** The pass for repo o/r over `world`, its runs' starts answering `start`, each start logged. */
const makeRun = (
  world: ReturnType<typeof makeWorld>,
  o: {
    start?: "started" | "for now";
    started?: Array<string>;
    botLogin?: Effect.Effect<string, unknown>;
  } = {},
) =>
  Effect.gen(function* () {
    const layer = sharedLayers(world.http);
    const store = yield* Store.ReviewStore;
    const repoStore = yield* Store.RepoStore;
    const made = Effect.gen(function* () {
      const app = yield* App;
      const i: RunOf = {
        repo: repo(),
        github: yield* GitHub,
        reviewing: yield* Reviewing,
        botLogin: o.botLogin ?? app.botLogin,
        place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
        store,
        repoStore,
        start: (ask) =>
          Effect.gen(function* () {
            o.started?.push(`start ${ask.repo} ${ask.pr} ${ask.attempt}`);
            if ((o.start ?? "started") === "for now")
              return { kind: "for now", why: "the runner is busy" } as const;
            yield* store.attemptAwaited(
              { review: ask.review, kind: "review", attempt: ask.attempt },
              0,
            );
            return { kind: "started" } as const;
          }),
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
    const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), 0);
    yield* wake(yield* makeRun(makeWorld({ codeowners: "src/a.ts @carol\n" })), store);
    const kept = keptOf(ended, "main", null, []);
    const at = { review: r.id, kind: "review", attempt: 1 } as const;
    expect(yield* store.attemptDelivered(at, HEAD, kept, { kind: "conclude" }, 1)).toBe("due");
    yield* TestClock.adjust(1_000);
    return { store, r, run: yield* makeRun(world, o) };
  });

const THREAD = (id: string, databaseId: number, title: string, isResolved: boolean) => ({
  id,
  isResolved,
  first: {
    databaseId,
    body: `a finding\n\n${Review.FINDING_MARKS[0]}${Review.threadTitle(title)} -->`,
    author: { __typename: "Bot", login: "mergeloop" },
  },
  rest: [],
});
const OURS = (id: number) => ({
  id,
  state: "CHANGES_REQUESTED",
  body: `Earlier head\n\n${REVIEW_MARKS[0]}\n${postMark(99, 1)}`,
  user: { login: "mergeloop[bot]", type: "Bot" },
});
/** The most GitHub's limit is waited out, a second on from 0: the transport's own bound. */
const LIMIT_UNTIL = 1_000 + MAX_RATE_LIMIT_SECS * 1000;

describe("a review, end to end", () => {
  it.effect("started, then its run delivered failed: concluded, its post sent, in order", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const started: Array<string> = [];
      const store = yield* Store.ReviewStore;
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), 0);
      const run = yield* makeRun(world, { started });
      // The first wake: taken, read and started; no post owed, so the App's login not read.
      const first = yield* wake(run, store);
      expect(started).toEqual(["start o/r 7 1"]);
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
        // The App by its slug, as a person would call it.
        expect(review?.body).toContain("@mergeloop ");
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
      yield* store.startReview(PR, HEAD, Option.none(), Option.some(OLD_HEAD), 0);
      yield* wake(yield* makeRun(world), store);
      expect(world.seen).toContain(`GET /repos/o/r/compare/${OLD_HEAD}...${HEAD}`);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("its PR's read failing at every try: ended failed by its worker, said on the PR", () =>
    Effect.gen(function* () {
      const world = makeWorld({ fail403On: new Set(["graphql pull"]) });
      const store = yield* Store.ReviewStore;
      const repoStore = yield* Store.RepoStore;
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), 0);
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
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), 0);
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
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), 0);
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
      const { store, r, run } = yield* delivered(
        world,
        { kind: "reviewed", output: { summary: "S.", findings: [f1] } },
        { botLogin: Effect.fail(new GitHubBudgetExceeded(900)) },
      );
      const woke = yield* wake(run, store);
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
