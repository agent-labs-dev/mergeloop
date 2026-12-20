// The review's pass for one repo (`Run.ts`), end to end over the GitHub client's own services and
// the repo's real stores, GitHub answering each request as a repo with one PR would: a review
// started, its run's delivery concluded, its post sent, in passes `wake` drives; the requests
// made, in order, and the times `wake` answers. Then a rate limit met at each stage.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GitHub, Reviewing, Tokens } from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { DEFAULT_BRANCH_FILE } from "../../github/src/files.ts";
import * as Q from "../../github/src/graphql/queries.ts";
import { THREAD_COMMENTS, THREADS } from "../../github/src/Reviewing.ts";
import { appLayer } from "../../github/test/support/app.ts";
import {
  answeredBy,
  type Call,
  clientLayer,
  INSTALLATION_TOKEN,
  repo,
  type Scripted,
} from "../../github/test/support/fake.ts";
import { keptOf } from "../src/Deliveries.ts";
import { type RunOf, reviewRun } from "../src/Run.ts";
import { wake } from "../src/Wake.ts";
import { LEASE_MS } from "../src/Worker.ts";

const PR = 7 as PrNumber;
const HEAD = "h".repeat(40);
const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];
const limited: Scripted = [
  403,
  "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 4102444800\r\n",
  "{}",
];

const PR_NODE = {
  number: 7,
  state: "OPEN",
  title: "t",
  body: "",
  isDraft: false,
  isCrossRepository: false,
  reviewDecision: null,
  baseRefName: "main",
  headRefName: "b7",
  headRefOid: HEAD,
  labels: { nodes: [{ name: "mergeloop" }] },
  files: { nodes: [] },
  stack: null,
  url: "u",
  createdAt: "2026-10-01T00:00:00Z",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  author: { __typename: "User", login: "ada", avatarUrl: "" },
  latestOpinionatedReviews: { nodes: [] },
  reviewRequests: { nodes: [] },
  commits: { nodes: [] },
};

/** What a request is, for the log: its method and path, or the GraphQL read it makes. */
const named = (c: Call): string => {
  if (c.path !== "/graphql") return `${c.method} ${c.path}`;
  // The client asks each query's rate limit too: the query as the client wrote it, without it.
  const q = (JSON.parse(c.body).query as string).replace(
    " rateLimit { cost remaining resetAt } ",
    "",
  );
  const known: ReadonlyArray<readonly [string, string]> = [
    [Q.PULL_REQUEST, "graphql pull"],
    [Q.CONFIG_FILE, "graphql config"],
    [THREADS, "graphql threads"],
    [THREAD_COMMENTS, "graphql thread comments"],
    [DEFAULT_BRANCH_FILE, "graphql codeowners"],
  ];
  return known.find(([query]) => query === q)?.[1] ?? `graphql ${q.slice(0, 60)}`;
};

/** GitHub as a repo with PR 7 has it; a request named in `limit` meets the rate limit. */
const github = (limit: ReadonlySet<string> = new Set()) => {
  const seen: Array<string> = [];
  let posted = false;
  const answer = (c: Call): Scripted => {
    const name = named(c);
    seen.push(name);
    if (limit.has(name)) return limited;
    switch (name) {
      case "GET /app":
        return ok({ slug: "mergeloop" });
      case "graphql pull":
        return ok({
          data: {
            repository: {
              pullRequest: PR_NODE,
              defaultBranchRef: { name: "main", rules: { nodes: [] } },
              codeowners0: null,
              codeowners1: null,
              codeowners2: null,
            },
          },
        });
      case "graphql config":
        return ok({
          data: {
            repository: {
              defaultBranchRef: { name: "main", target: { oid: "t", c0: null, c1: null } },
            },
          },
        });
      case "graphql threads":
      case "graphql thread comments":
        return ok({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
              },
            },
          },
        });
      case "GET /repos/o/r/git/ref/heads/main":
        return ok({ object: { sha: "o".repeat(40) } });
      case "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1":
        return ok(
          posted
            ? [
                {
                  id: 9,
                  state: "APPROVED",
                  body: "",
                  user: { login: "mergeloop[bot]", type: "Bot" },
                },
              ]
            : [],
        );
      case "GET /repos/o/r/pulls/7/files?per_page=1":
        return ok([{ filename: "a.ts" }]);
      case "graphql codeowners":
        return ok({
          data: {
            repository: { defaultBranchRef: { name: "main", target: { oid: "t", file: null } } },
          },
        });
      case "POST /repos/o/r/pulls/7/reviews":
        posted = true;
        return ok({ id: 9 });
      default:
        return [404, "", JSON.stringify({ message: `no answer for ${name}` })];
    }
  };
  const { http, calls } = answeredBy(answer) as unknown as {
    http: Layer.Layer<never>;
    calls: Array<Call>;
  };
  return { http, calls, seen };
};

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

/** The pass for repo o/r over `gh`, its starts logged, the repo's stores those provided. */
const runOver = (gh: ReturnType<typeof github>, started: Array<string>) =>
  Effect.gen(function* () {
    const layer = Layer.mergeAll(
      clientLayer(gh.http as never),
      Reviewing.layer.pipe(
        Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
        Layer.provide(appLayer(gh.http as never)),
        Layer.provide(gh.http as never),
      ),
    );
    const store = yield* Store.ReviewStore;
    const repoStore = yield* Store.RepoStore;
    const made = Effect.gen(function* () {
      const i: RunOf = {
        repo: repo(),
        github: yield* GitHub,
        reviewing: yield* Reviewing,
        botLogin: Effect.succeed("mergeloop[bot]"),
        place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
        store,
        repoStore,
        start: (ask) =>
          Effect.gen(function* () {
            started.push(`start ${ask.pr} ${ask.attempt}`);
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

describe("a review, end to end", () => {
  it.effect(
    "started, its delivery concluded, its post sent: the requests in order, the times",
    () =>
      Effect.gen(function* () {
        const gh = github();
        const started: Array<string> = [];
        const store = yield* Store.ReviewStore;
        const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), 0);
        const run = yield* runOver(gh, started);
        // The first wake: the review taken, prepared and started; then nothing more to take.
        const first = yield* wake(run, store);
        expect(started).toEqual(["start 7 1"]);
        // The PR, whether it is told to merge, its threads, the base's head: then its run started.
        expect(gh.seen).toEqual([
          "graphql pull",
          "graphql config",
          "graphql threads",
          "GET /repos/o/r/git/ref/heads/main",
        ]);
        // A second pass took nothing: due again when its run's lease runs out.
        expect(first.passes.map((p) => p.ran?.kind)).toEqual(["started", "none"]);
        expect(first.next).toEqual(Option.some(LEASE_MS));
        gh.seen.length = 0;
        // Its run delivered: the conclusion's end due.
        const at = { review: r.id, kind: "review", attempt: 1 } as const;
        const kept = keptOf({ kind: "failed", why: "the run failed" }, "main", null, []);
        expect(yield* store.attemptDelivered(at, HEAD, kept, { kind: "conclude" }, 1)).toBe("due");
        yield* TestClock.adjust(1_000);
        const second = yield* wake(run, store);
        // The conclusion reads the PR, whether it is told to merge, and whom to ask: no code
        // owners at any place, nobody requested, so nobody. Then its post: the PR, its threads,
        // MergeLoop's reviews, its first file, the review sent, and its threads read again.
        expect(gh.seen).toEqual([
          "graphql pull",
          "graphql config",
          "graphql codeowners",
          "graphql codeowners",
          "graphql codeowners",
          "graphql pull",
          "graphql thread comments",
          "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
          "GET /repos/o/r/pulls/7/files?per_page=1",
          "POST /repos/o/r/pulls/7/reviews",
          "graphql thread comments",
        ]);
        expect(
          second.passes.map((p) => [
            p.due.map((d) => d.kind),
            p.posts.map((x) => x.kind),
            p.ran?.kind,
          ]),
        ).toEqual([[["concluded"], ["posted"], "none"]]);
        expect(second.next).toEqual(Option.none());
        expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("failed");
      }).pipe(Effect.provide(stores)),
  );

  /** A review started, its run delivered failed, its end due: the first wake's work done. */
  const delivered = (gh: ReturnType<typeof github>) =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), 0);
      const run = yield* runOver(gh, []);
      yield* wake(run, store);
      const at = { review: r.id, kind: "review", attempt: 1 } as const;
      const kept = keptOf({ kind: "failed", why: "the run failed" }, "main", null, []);
      yield* store.attemptDelivered(at, HEAD, kept, { kind: "conclude" }, 1);
      yield* TestClock.adjust(1_000);
      gh.seen.length = 0;
      return { store, r, run };
    });

  /** The wake met the limit: its pass stopped there, the wake's time the limit's. */
  const stoppedAt = (woke: {
    passes: ReadonlyArray<{ limited?: Option.Option<number> }>;
    next: Option.Option<number>;
  }) => {
    const last = woke.passes.at(-1)?.limited;
    expect(last).toBeDefined();
    expect(Option.isSome(last ?? Option.none())).toBe(true);
    expect(woke.next).toEqual(last);
    expect(woke.passes).toHaveLength(1);
  };

  it.effect("GitHub's rate limit on the start's read: the pass stops, nothing spent", () =>
    Effect.gen(function* () {
      const gh = github(new Set(["graphql pull"]));
      const started: Array<string> = [];
      const store = yield* Store.ReviewStore;
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), 0);
      const woke = yield* wake(yield* runOver(gh, started), store);
      stoppedAt(woke);
      expect(gh.seen).toEqual(["graphql pull"]);
      expect(started).toEqual([]);
      const back = Option.getOrThrow(yield* store.review(r.id));
      expect([back.status, back.attempts]).toEqual(["pending", 0]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("GitHub's rate limit on the conclusion's read: the end stays due, nothing kept", () =>
    Effect.gen(function* () {
      const gh = github();
      const { store, r, run } = yield* delivered(gh);
      const limit = github(new Set(["graphql pull"]));
      const woke = yield* wake(yield* runOver(limit, []), store);
      stoppedAt(woke);
      expect(limit.seen).toEqual(["graphql pull"]);
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("running");
      // Its end still due, the store's state as the delivery left it.
      expect((yield* store.endsDue).map((e) => e.review)).toEqual([r.id]);
      void run;
    }).pipe(Effect.provide(stores)),
  );

  it.effect("GitHub's rate limit on the post's write: the post stays owed, the pass stops", () =>
    Effect.gen(function* () {
      const gh = github();
      const { store, r } = yield* delivered(gh);
      const limit = github(new Set(["POST /repos/o/r/pulls/7/reviews"]));
      const woke = yield* wake(yield* runOver(limit, []), store);
      stoppedAt(woke);
      expect(limit.seen.at(-1)).toBe("POST /repos/o/r/pulls/7/reviews");
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("failed");
      expect((yield* store.postsDue).map((p) => [p.review, p.triedAt])).toEqual([
        [r.id, undefined],
      ]);
    }).pipe(Effect.provide(stores)),
  );
});
