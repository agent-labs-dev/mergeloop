// The post of a review, sent (`Sending.ts`), over the real store and a fake GitHub that keeps what
// was written: its threads with their comments, MergeLoop's reviews, whom it asked, whether it
// dismissed. Each test asserts every call to GitHub and every store write, by name and in order,
// but the cut-and-replay tests, which compare what a post cut and replayed leaves (GitHub, each
// finding's threaded flag, the PR's activity, the posts owed) with what the post uncut leaves.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review, ReviewSettings } from "@mergeloop/core";
import {
  COMMENTS_IN_BODY,
  type CommentedThread,
  GitHubBudgetExceeded,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  GitHubRefused,
  RequestCount,
  type ThreadComment,
  withComments,
} from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { conclusion, pass } from "../src/Conclusion.ts";
import { keptOf } from "../src/Deliveries.ts";
import { endKey, postKey } from "../src/Keys.ts";
import { REVIEW_MARKS } from "../src/Pass.ts";
import { openedMark, postMark } from "../src/Post.ts";
import {
  BUDGET_HELD_POST,
  LIMITS_HELD_POST,
  nextTry,
  OWED_PAST_BOUND,
  POST_OWED_MS,
  POST_RETRY_MS,
  type PostOutcome,
  REVIEWERS_PER_POST,
  REVIEWERS_PER_REQUEST,
  sendDue,
  sending,
} from "../src/Sending.ts";
import { nextPass } from "../src/Wake.ts";
import { LIMIT_UNTOLD_MS, worker } from "../src/Worker.ts";

const stores = Store.layer.pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  // The wake's request counter, fresh for each test.
  Layer.merge(Layer.sync(RequestCount, () => ({ count: 0 }))),
);

/** The work before a unit in the wake: `n` requests already sent. */
const spentBy = (n: number) =>
  RequestCount.use((c) =>
    Effect.sync(() => {
      c.count = n;
    }),
  );
const T0 = 1_000_000;
const PR = 7 as PrNumber;
const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const A = "a".repeat(40);
const B = "b".repeat(40);
const SHORT = "aaaaaaa";

const judged = (id: string, title: string, o: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id,
    kind: "other",
    title,
    file: "src/a.rs",
    line: 3,
    confidence: 90,
    lean: "change",
    finding: "the loop never ends",
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "bound it",
    asked: false,
    sent_back: true,
    bar: 50,
    ...o,
  });

/** A finding's thread's first comment, as MergeLoop opens one. */
const opener = (title: string) =>
  `a finding\n\n${Review.FINDING_MARKS[0]}${Review.threadTitle(title)} -->`;

interface Thread {
  id: string;
  resolved: boolean;
  commentId: number;
  comments: Array<{ body: string; ours: boolean }>;
  /** Its PR: `PR` where not said. */
  pr?: number;
}

/** One request sent, as GitHub's client counts it on the wake's counter. */
const counted = RequestCount.use((c) =>
  Effect.sync(() => {
    c.count++;
  }),
);

/**
 * GitHub as the post reads and writes it. `cut.at` names the write, by its count from 1, that
 * fails with a 502; with `cut.taken`, GitHub took it first (an answer lost), and `cut.changed`
 * says whether that changed what GitHub shows. `errors` fails a call by its name, or by its first
 * words; `settles` fails the store's settle that many times first.
 */
const github = (o: {
  head?: string;
  fork?: boolean;
  threads?: Array<Thread>;
  refuses?: ReadonlyArray<string>;
  errors?: Record<string, unknown>;
  lagging?: boolean;
  went?: "lines" | "body";
  noFiles?: boolean;
  /** The PR's author: `Ada` unless said, none for one gone. */
  author?: Option.Option<string>;
  /** Those already asked for a review on the PR, as its read shows them. */
  requested?: ReadonlyArray<string>;
  /** Whether the PR is still told to merge: open, labeled, in a lane. So unless said. */
  queued?: boolean;
  /** The branch the PR merges into: `main` unless given. */
  trunk?: string;
  /** Run as the PR is read for whether it is still told to merge: another writer meanwhile. */
  duringTold?: Effect.Effect<unknown, unknown>;
  /** Fails a call by its name on its nth time, counted from 1. */
  nth?: Record<string, ReadonlyMap<number, unknown>>;
  /** Those who reviewed the PR's head, as its reviews' read lists them. */
  reviewedBy?: ReadonlyArray<string>;
  /** Other reviews on the PR, as given. */
  otherReviews?: ReadonlyArray<{
    login: string;
    commitId: string | undefined;
    state: string | undefined;
  }>;
}) => {
  const state = {
    threads: o.threads ?? [],
    reviews: [] as Array<string>,
    asked: [] as Array<string>,
    dismissed: false,
  };
  const calls: Array<string> = [];
  let writes = 0;
  let nextComment = 100;
  const cut: { at?: number; taken?: boolean; changed?: boolean } = {};
  const shown = () => JSON.stringify(state);
  /** Call `name`: a read answers `f`'s; a write does what `f` does, which may fail. */
  const call = <A>(name: string, f: () => Effect.Effect<A, unknown>, write = false) =>
    Effect.suspend(() => {
      const sent = answering(f, write);
      calls.push(name);
      const failing = Object.entries(o.errors ?? {}).find(
        ([n]) => name === n || name.startsWith(`${n} `),
      );
      if (failing !== undefined) return Effect.fail(failing[1]);
      const nth = o.nth?.[name]?.get(calls.filter((c) => c === name).length);
      if (nth !== undefined) return Effect.fail(nth);
      return Effect.andThen(counted, sent());
    });
  /** Its answer, once the request is counted. */
  const answering =
    <A>(f: () => Effect.Effect<A, unknown>, write: boolean) =>
    () =>
      Effect.suspend(() => {
        if (!write) return f();
        writes++;
        if (writes !== cut.at) return f();
        const lost = Effect.fail(new GitHubFailed({ reason: `write ${writes}: 502` }));
        if (cut.taken !== true) return lost;
        const was = shown();
        return Effect.flatMap(Effect.ignore(f()), () => {
          cut.changed = shown() !== was;
          return lost;
        });
      });
  const copy = (pr: number): ReadonlyArray<CommentedThread> =>
    state.threads
      .filter((t) => (t.pr ?? PR) === pr)
      .map(({ pr: _, ...t }) => ({ ...t, comments: t.comments.map((c) => ({ ...c })) }));
  const thread = (by: (t: Thread) => boolean, what: string) =>
    Effect.suspend(() => {
      const t = state.threads.find(by);
      return t === undefined ? Effect.fail(new GitHubNotFound({ what })) : Effect.succeed(t);
    });
  let before: ReadonlyArray<CommentedThread> | undefined;
  return {
    state,
    calls,
    cut,
    writes: () => writes,
    deps: {
      told: () =>
        Effect.as(
          o.duringTold ?? Effect.void,
          o.queued === false
            ? ({ requested: false } as const)
            : ({
                requested: true,
                settings: defaultSettings(),
                bars: ReviewSettings.DEFAULT_SETTINGS,
              } as const),
        ),
      pull: (pr: PrNumber) =>
        call(`pull ${pr}`, () =>
          Effect.succeed({
            head: o.head ?? A,
            fork: o.fork ?? false,
            base: "main",
            trunk: o.trunk ?? "main",
            private: false,
            changedFiles: 1,
            author: o.author ?? Option.some("Ada"),
            // As GitHub shows them: those a test names, and those asked since.
            requested: [...(o.requested ?? []), ...state.asked],
          }),
        ),
      pullHead: (pr: PrNumber) => call(`pull head ${pr}`, () => Effect.succeed(o.head ?? A)),
      threads: (pr: PrNumber) =>
        call(`threads ${pr}`, () =>
          Effect.sync(() => {
            // A lagging read after the writes still shows the threads as they were before them.
            if (o.lagging === true && before !== undefined) return before;
            before = copy(pr);
            return before;
          }),
        ),
      ourReviews: (pr: PrNumber) =>
        call(`reviews ${pr}`, () =>
          Effect.succeed({
            ours: [...state.reviews],
            others: [
              ...(o.reviewedBy ?? []).map((login) => ({
                login,
                commitId: o.head ?? A,
                state: "COMMENTED",
              })),
              ...(o.otherReviews ?? []),
            ],
          }),
        ),
      firstFile: (pr: PrNumber) =>
        call(`first file ${pr}`, () =>
          Effect.succeed(o.noFiles === true ? Option.none() : Option.some("src/a.rs")),
        ),
      reviewLines: (
        pr: PrNumber,
        head: string,
        verdict: string,
        body: string,
        comments: ReadonlyArray<{ readonly body: string }>,
      ) =>
        call(
          `review ${head.slice(0, 7)} ${verdict} ${comments.length}`,
          () =>
            Effect.sync(() => {
              // As `reviewLines` sends it: in the body, the comments in it.
              state.reviews.push(
                o.went === "body"
                  ? withComments(body, comments as ReadonlyArray<ThreadComment>)
                  : body,
              );
              if (o.went !== "body")
                for (const c of comments) {
                  nextComment++;
                  state.threads.push({
                    id: `N${nextComment}`,
                    resolved: false,
                    commentId: nextComment,
                    comments: [{ body: c.body, ours: true }],
                    ...(pr === PR ? {} : { pr }),
                  });
                }
              return o.went ?? "lines";
            }),
          true,
        ),
      reply: (_pr: PrNumber, commentId: number, body: string) =>
        call(
          `reply ${commentId}`,
          () =>
            Effect.map(
              thread((t) => t.commentId === commentId, `comment ${commentId}`),
              (t) => void t.comments.push({ body, ours: true }),
            ),
          true,
        ),
      resolve: (id: string, resolved: boolean) =>
        call(
          `resolve ${id} ${resolved}`,
          () =>
            Effect.map(
              thread((t) => t.id === id, `thread ${id}`),
              (t) => {
                t.resolved = resolved;
              },
            ),
          true,
        ),
      request: (pr: PrNumber, asked: ReadonlyArray<string>) =>
        call(
          `request ${pr} ${asked.join(",")}`,
          () =>
            asked.some((l) => (o.refuses ?? []).includes(l))
              ? Effect.fail(new GitHubRefused({ reason: "request reviewers: 422" }))
              : Effect.sync(() => {
                  for (const l of asked) if (!state.asked.includes(l)) state.asked.push(l);
                }),
          true,
        ),
      // Dismissing what is dismissed already dismisses nothing.
      dismiss: (pr: PrNumber, _message: string) =>
        call(
          `dismiss ${pr}`,
          () =>
            Effect.sync(() => {
              state.dismissed = true;
            }),
          true,
        ),
    },
  };
};

/**
 * The sender over `gh` and the store, every store write it makes logged in `gh.calls` too; the
 * settle failing `failSettles` times first.
 */
const sender = (
  gh: ReturnType<typeof github>,
  failSettles = 0,
  over?: Store.ReviewStore["Service"],
) =>
  Effect.gen(function* () {
    let failing = failSettles;
    const store = over ?? (yield* Store.ReviewStore);
    const repo = yield* Store.RepoStore;
    const settle = Store.postDoneSaying(store, repo);
    return sending({
      repo: REPO,
      mention: Effect.succeed("@mergeloop"),
      ...gh.deps,
      store: {
        review: store.review,
        reviewAtHead: store.reviewAtHead,
        markThreaded: (id, ids, now) =>
          Effect.andThen(
            Effect.sync(() => gh.calls.push(`markThreaded ${id} ${ids.join(",")}`)),
            store.markThreaded(id, ids, now),
          ),
      },
      settle: (id, end, now, said, ended) =>
        Effect.andThen(
          Effect.sync(() =>
            gh.calls.push(`settle ${id} ${end}${said === undefined ? "" : ` ${said.kind}`}`),
          ),
          failing-- > 0
            ? Effect.fail(new Error("the store is busy"))
            : settle(id, end, now, said, ended),
        ),
    });
  });

/** A review of `head`, ended with `findings` and asking `asked`: its post owed for end 1. */
const ended = (
  findings: ReadonlyArray<Review.Judged>,
  o: {
    head?: string;
    asked?: ReadonlyArray<string>;
    status?: "changes" | "asks" | "approved" | "failed";
    pr?: PrNumber;
    /** When the end is said on the PR's activity, in its own commit, as a conclusion says it. */
    said?: number;
  } = {},
) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const repo = yield* Store.RepoStore;
    const pr = o.pr ?? PR;
    const r = yield* store.startReview(pr, o.head ?? A, "main", Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(600_000, T0));
    const done = {
      status: o.status ?? "changes",
      error: o.status === "failed" ? Option.some("the run failed") : Option.none(),
      refused: false,
      ranOut: Option.none(),
      summary: "it reads well",
      findings,
      asked: o.asked ?? [],
    };
    const end = { kind: "done", done, settles: [] } as const;
    const by = { kind: "claim", claim: c.claim } as const;
    expect(
      o.said === undefined
        ? yield* store.concludeReview(r.id, by, end, T0)
        : yield* Store.concludeSaying(store, repo)(r.id, by, end, o.said, {
            pr,
            kind: "review-sent-back",
            message: "sent it back",
            key: endKey(r.id, 1),
          }),
    ).toBe(true);
    expect(yield* store.postsDue).toContainEqual({ review: r.id, end: 1 });
    return Option.getOrThrow(yield* store.review(r.id));
  });

const exec = (q: string, ...p: ReadonlyArray<string | number>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Record<string, unknown>>(q, p));

/** The PR's activity: each line's kind, message and key. */
const activity = exec("SELECT kind, message, effect_key AS key FROM events ORDER BY seq");

// The plan of the whole case: a held finding's resolved thread, a new one, a cleared one, and
// whom it asks.
const back = judged("f1", "The loop never ends");
const fresh = judged("f2", "The lock is held twice");
const whole = () => [
  {
    id: "T1",
    resolved: true,
    commentId: 1,
    comments: [{ body: opener("The loop never ends"), ours: true }],
  },
  {
    id: "T9",
    resolved: false,
    commentId: 9,
    comments: [{ body: opener("An old finding"), ours: true }],
  },
];
const READS = ["pull 7", "threads 7", "reviews 7", "first file 7"];
/** The writes of the whole case, asking no one. */
const SENT = [
  "resolve T1 false",
  "reply 1",
  "review aaaaaaa REQUEST_CHANGES 1",
  // Its new thread's finding, marked as soon as GitHub took the review on its lines.
  "markThreaded 1 f2",
  "reply 9",
  "resolve T9 true",
];
/** The same, the review's comments put in its body: none marked then. */
const SENT_IN_BODY = SENT.filter((c) => !c.startsWith("markThreaded"));
const WRITES = [
  "resolve T1 false",
  "reply 1",
  "review aaaaaaa REQUEST_CHANGES 1",
  "markThreaded 1 f2",
  "reply 9",
  "resolve T9 true",
  "request 7 mona,octo/team",
];

/** What a post leaves: what GitHub shows, each finding's threaded flag, the activity, the owed. */
const leaves = (gh: ReturnType<typeof github>, id: number) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const r = Option.getOrThrow(yield* store.review(id));
    return {
      github: JSON.parse(JSON.stringify(gh.state)),
      threaded: r.findings.map((f) => [f.finding.id, f.threaded]),
      activity: yield* activity,
      owed: yield* store.postsDue,
    };
  });

const ask = judged("f3", "Is this intended", { asked: true, sent_back: false });
const many = Array.from({ length: REVIEWERS_PER_REQUEST + 2 }, (_, n) => `u${n}`);

/** The posts the cut-and-replay tests cut: each with how many writes it makes. */
const CASES = [
  {
    name: "reopen, reply, review, clear, resolve, request",
    review: ended([back, fresh], { asked: ["mona", "octo/team"] }),
    github: () => ({ threads: whole() }),
    writes: 6,
    dismissal: undefined,
    notAsked: [],
  },
  {
    name: "the review in its body, a dismissal, whom it asks: the first fifteen",
    review: ended([ask], { status: "asks", asked: many }),
    github: () => ({ went: "body" as const }),
    writes: 3,
    // As the Rust: a dismissal that fails is said, and the post goes on without it.
    dismissal: 2,
    // Seventeen named: the two past fifteen not asked.
    notAsked: ["request 2 more not asked"],
  },
];

describe("the post of the PR's newest review", () => {
  it.effect(
    "sends the plan's steps in order, reads the threads again, marks them, and settles",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([back, fresh], { asked: ["mona", "ada", "octo/team"] });
        const gh = github({ threads: whole() });
        const s = yield* sender(gh);
        expect(yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
          kind: "posted",
          review: r.id,
          skipped: [],
        });
        // The PR's author is never asked: GitHub refuses it.
        expect(gh.calls).toEqual([
          ...READS,
          ...WRITES,
          "threads 7",
          `markThreaded ${r.id} f1,f2`,
          `settle ${r.id} 1`,
        ]);
        expect(gh.state.reviews).toHaveLength(1);
        expect(gh.state.reviews[0]?.endsWith(postMark(r.id, 1))).toBe(true);
        expect(gh.state.asked).toEqual(["mona", "octo/team"]);
        const after = Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id));
        expect(after.findings.map((f) => [f.finding.id, f.threaded])).toEqual([
          ["f1", true],
          ["f2", true],
        ]);
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
        expect(yield* activity).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  for (const c of CASES)
    for (const taken of [false, true])
      it.effect(
        `${c.name}: cut at every write${taken ? ", GitHub having taken it" : ""}, then replayed: one post`,
        () =>
          Effect.gen(function* () {
            // The post uncut: what it leaves, and how many writes it makes.
            const [uncut, writes] = yield* Effect.gen(function* () {
              const r = yield* c.review;
              const gh = github(c.github());
              expect(
                (yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind,
              ).toBe("posted");
              return [yield* leaves(gh, r.id), gh.writes()] as const;
            }).pipe(Effect.provide(stores));
            expect(writes).toBe(c.writes);
            for (let at = 1; at <= writes; at++) {
              yield* Effect.gen(function* () {
                const r = yield* c.review;
                const gh = github(c.github());
                const s = yield* sender(gh);
                gh.cut.at = at;
                gh.cut.taken = taken;
                const first = yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1);
                // Taken, GitHub shows it; else nothing of it.
                expect(gh.cut.changed).toBe(taken ? true : undefined);
                if (at === c.dismissal) {
                  expect(first).toEqual({
                    kind: "posted",
                    review: r.id,
                    skipped: ["dismiss", ...c.notAsked],
                  });
                  expect(yield* leaves(gh, r.id)).toEqual({
                    ...uncut,
                    github: { ...uncut.github, dismissed: taken },
                  });
                  return;
                }
                expect(first.kind).toBe("left owed");
                expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([
                  { review: r.id, end: 1 },
                ]);
                gh.cut.at = undefined;
                expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("posted");
                expect(yield* leaves(gh, r.id)).toEqual(uncut);
              }).pipe(Effect.provide(stores));
            }
          }),
      );

  it.effect(
    "the settle failing after everything was sent: the next pass sends nothing new and settles",
    () =>
      Effect.gen(function* () {
        const uncut = yield* Effect.gen(function* () {
          const r = yield* ended([back, fresh], { asked: ["mona", "octo/team"] });
          const gh = github({ threads: whole() });
          yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1);
          return yield* leaves(gh, r.id);
        }).pipe(Effect.provide(stores));
        yield* Effect.gen(function* () {
          const r = yield* ended([back, fresh], { asked: ["mona", "octo/team"] });
          const gh = github({ threads: whole() });
          const s = yield* sender(gh, 1);
          expect(yield* Effect.flip(s.sendPost({ review: r.id, end: 1 }, T0 + 1))).toEqual(
            new Error("the store is busy"),
          );
          expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([{ review: r.id, end: 1 }]);
          const shown = JSON.stringify(gh.state);
          gh.calls.length = 0;
          expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("posted");
          // Who is asked already is not asked again; a team is, which the PR's read does not
          // show: nothing new on GitHub.
          expect(gh.calls).toEqual([
            ...READS,
            "request 7 octo/team",
            "threads 7",
            `markThreaded ${r.id} f1,f2`,
            `settle ${r.id} 1`,
          ]);
          expect(JSON.stringify(gh.state)).toBe(shown);
          expect(yield* leaves(gh, r.id)).toEqual(uncut);
        }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "its threads read again lagging: the threads its review opened are marked all the same, and a replay opens none again",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([back, fresh]);
        const gh = github({ threads: whole(), lagging: true });
        const s = yield* sender(gh);
        expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("posted");
        expect(gh.calls).toEqual([
          ...READS,
          ...SENT,
          "threads 7",
          `markThreaded ${r.id} f1,f2`,
          `settle ${r.id} 1`,
        ]);
        // Were it owed again: the review is found by its mark, and nothing is opened twice.
        const again = github({ threads: gh.state.threads });
        again.state.reviews.push(...gh.state.reviews);
        expect(yield* (yield* sender(again)).sendPost({ review: r.id, end: 1 }, T0 + 2)).toEqual({
          kind: "posted",
          review: r.id,
          skipped: [],
        });
        expect(again.calls).toEqual([
          ...READS,
          "threads 7",
          `markThreaded ${r.id} f1,f2`,
          `settle ${r.id} 1`,
        ]);
        expect(
          again.state.threads.filter((t) => t.comments[0]?.body.includes("lock")),
        ).toHaveLength(1);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "its comments put in the review's body: no thread, none marked but the one it had",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([back, fresh]);
        const gh = github({ threads: whole(), went: "body" });
        expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
          "posted",
        );
        expect(gh.calls).toEqual([
          ...READS,
          ...SENT_IN_BODY,
          "threads 7",
          `markThreaded ${r.id} f1`,
          `settle ${r.id} 1`,
        ]);
      }).pipe(Effect.provide(stores)),
  );
});

describe("the findings a post marks threaded", () => {
  it.effect("none: nothing marked", () =>
    Effect.gen(function* () {
      const r = yield* ended([], { status: "approved" });
      const gh = github({ threads: whole().slice(1) });
      expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
        "posted",
      );
      expect(gh.calls).toEqual([
        ...READS,
        "reply 9",
        "resolve T9 true",
        "dismiss 7",
        "threads 7",
        `settle ${r.id} 1`,
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a review that opens no thread: nothing marked when GitHub takes it", () =>
    Effect.gen(function* () {
      const r = yield* ended([], { status: "failed" });
      const gh = github({});
      expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
        "posted",
      );
      expect(gh.calls).toEqual([
        ...READS,
        "review aaaaaaa COMMENT 0",
        "threads 7",
        `settle ${r.id} 1`,
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a finding about the whole PR, in the review's body: not threaded", () =>
    Effect.gen(function* () {
      const about = judged("f4", "The PR as a whole", { file: null });
      const r = yield* ended([fresh, about]);
      const gh = github({ noFiles: true });
      expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
        "posted",
      );
      expect(gh.calls).toEqual([
        ...READS,
        "review aaaaaaa REQUEST_CHANGES 1",
        "markThreaded 1 f2",
        "threads 7",
        `markThreaded ${r.id} f2`,
        `settle ${r.id} 1`,
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a finding about the whole PR, on its first file, the threads read again lagging: threaded",
    () =>
      Effect.gen(function* () {
        const about = judged("f4", "The PR as a whole", { file: null });
        const r = yield* ended([about]);
        const gh = github({ lagging: true });
        expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
          "posted",
        );
        expect(gh.calls).toEqual([
          ...READS,
          "review aaaaaaa REQUEST_CHANGES 1",
          "markThreaded 1 f4",
          "threads 7",
          `markThreaded ${r.id} f4`,
          `settle ${r.id} 1`,
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("a thread gone while it is sent: its finding not threaded", () =>
    Effect.gen(function* () {
      const r = yield* ended([back, fresh]);
      const gh = github({ threads: whole(), lagging: false });
      const reply = gh.deps.reply;
      gh.deps.reply = (pr, commentId, body) =>
        commentId === 1
          ? Effect.suspend(() => {
              gh.calls.push("reply 1");
              gh.state.threads.splice(
                gh.state.threads.findIndex((t) => t.id === "T1"),
                1,
              );
              return Effect.fail(new GitHubNotFound({ what: "comment 1" }));
            })
          : reply(pr, commentId, body);
      const out = yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1);
      expect(out).toEqual({ kind: "posted", review: r.id, skipped: ["reply 1"] });
      expect(gh.calls).toEqual([
        ...READS,
        ...SENT,
        "threads 7",
        `markThreaded ${r.id} f2`,
        `settle ${r.id} 1`,
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("the threads read again failing: the post owed, its writes found on the replay", () =>
    Effect.gen(function* () {
      const r = yield* ended([back, fresh]);
      const gh = github({ threads: whole() });
      const threads = gh.deps.threads;
      let reads = 0;
      gh.deps.threads = (pr) =>
        ++reads === 2
          ? Effect.suspend(() => {
              gh.calls.push("threads 7");
              return Effect.fail(new GitHubFailed({ reason: "502" }));
            })
          : threads(pr);
      const s = yield* sender(gh);
      expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("left owed");
      expect(gh.calls).toEqual([...READS, ...SENT, "threads 7"]);
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([{ review: r.id, end: 1 }]);
      gh.calls.length = 0;
      expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 2)).kind).toBe("posted");
      expect(gh.calls).toEqual([
        ...READS,
        "threads 7",
        `markThreaded ${r.id} f1,f2`,
        `settle ${r.id} 1`,
      ]);
      expect(gh.state.reviews).toHaveLength(1);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a post owed again after a drop, settled by what its try met", () => {
  /** Review `r`'s post dropped and owed again: its post due, at its first round. */
  const again = (r: Store.ReviewRecord) =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      expect(yield* store.postDone(r.id, 1, T0, "dropped")).toBe(true);
      expect(yield* store.reowePost(r.id, T0 + 1)).toBe(true);
      const [due] = yield* store.postsDue;
      expect(due).toMatchObject({ review: r.id, end: 1, round: 1 });
      return due as Store.PostDue;
    });

  it.effect(
    "each line it then says is under its round's key: its PR gone, superseded, refused, given up past its day",
    () =>
      Effect.gen(function* () {
        for (const how of ["gone", "superseded", "refused", "past its day"] as const)
          yield* Effect.gen(function* () {
            const store = yield* Store.ReviewStore;
            const r = yield* ended(how === "refused" ? [back, fresh] : [back]);
            const due = yield* again(r);
            const gh = github(
              how === "gone"
                ? { errors: { threads: new GitHubNotFound({ what: "pull 7", pr: 7 }) } }
                : how === "superseded"
                  ? { head: B }
                  : how === "refused"
                    ? {
                        threads: whole(),
                        errors: { "review aaaaaaa": new GitHubRefused({ reason: "422" }) },
                      }
                    : {},
            );
            const s = yield* sender(gh);
            const out =
              how === "past its day"
                ? yield* s.abandon(due, T0 + 2, true)
                : yield* s.sendPost(due, T0 + 2);
            expect(out.kind, how).toBe(how === "superseded" ? "superseded" : "given up");
            const said = (yield* activity).at(-1);
            expect(said?.key, how).toBe(postKey(r.id, 1, 1));
            // Given up, whatever its tries reached, kept as given up; superseded, not.
            expect(Option.getOrThrow(yield* store.review(r.id)).postEnded, how).toBe(
              how === "superseded" ? undefined : "given_up",
            );
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "approved by a person while dropped: owed again, it clears the earlier thread, dismisses, and marks nothing threaded",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const r = yield* ended([ask], { status: "asks" });
        expect(
          yield* store.answerReview(
            r.id,
            { answers: new Map(), by: "mona", note: "", status: "approved" },
            T0,
          ),
        ).toBe(true);
        const due = yield* again(r);
        // An earlier review's thread of the same finding, open on GitHub.
        const gh = github({
          threads: [
            {
              id: "T3",
              resolved: false,
              commentId: 3,
              comments: [{ body: opener("Is this intended"), ours: true }],
            },
          ],
        });
        expect(yield* (yield* sender(gh)).sendPost(due, T0 + 2)).toMatchObject({ kind: "posted" });
        expect(gh.calls.some((c) => c.startsWith("review "))).toBe(false);
        expect(gh.calls).toContain("reply 3");
        expect(gh.calls).toContain("resolve T3 true");
        expect(gh.calls).toContain("dismiss 7");
        expect(gh.calls.some((c) => c.startsWith("markThreaded"))).toBe(false);
        const after = Option.getOrThrow(yield* store.review(r.id));
        expect(after.findings.every((f) => !f.threaded)).toBe(true);
      }).pipe(Effect.provide(stores)),
  );
});

describe("a post settled by what its read said", () => {
  it.effect("superseded: settled with its line, keyed by the post, the review and the end", () =>
    Effect.gen(function* () {
      const r = yield* ended([back]);
      const gh = github({ head: B });
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "superseded",
        review: r.id,
      });
      expect(gh.calls).toEqual(["pull 7", `settle ${r.id} 1 review-post-superseded`]);
      expect(yield* activity).toEqual([
        {
          kind: "review-post-superseded",
          // Decided before anything posted could be read: claims nothing posted.
          message: `the post of the review of \`${SHORT}\` was not finished (a newer head's review took its place)`,
          key: postKey(r.id, 1),
        },
      ]);
      expect(postKey(r.id, 1)).toBe(`review-post:${r.id}:end:1`);
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("superseded, settled meanwhile: not owed, nothing said", () =>
    Effect.gen(function* () {
      const r = yield* ended([back]);
      expect(yield* (yield* Store.ReviewStore).postDone(r.id, 1, T0 + 1)).toBe(true);
      const gh = github({ head: B });
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 2)).toEqual({
        kind: "not owed",
        review: r.id,
      });
      expect(gh.calls).toEqual(["pull 7", `settle ${r.id} 1 review-post-superseded`]);
      expect(yield* activity).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "moved (an author's retry came between) or missing: nothing sent, nothing settled",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([back]);
        const gh = github({});
        const s = yield* sender(gh);
        expect(yield* s.sendPost({ review: r.id, end: 2 }, T0 + 1)).toEqual({
          kind: "not owed",
          review: r.id,
        });
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        expect(
          yield* s.sendPost({ review: 99, end: 1 }, T0 + 1).pipe(Effect.provide(logged)),
        ).toEqual({ kind: "not owed", review: 99 });
        expect(gh.calls).toEqual([]);
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([{ review: r.id, end: 1 }]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("an author's retry landing during the reads: nothing written", () =>
    Effect.gen(function* () {
      const r = yield* ended([], { status: "failed" });
      const store = yield* Store.ReviewStore;
      const gh = github({});
      // The first file is the last read: the author retries the review meanwhile.
      const firstFile = gh.deps.firstFile;
      gh.deps.firstFile = (pr) =>
        Effect.tap(firstFile(pr), () =>
          Effect.flatMap(
            Effect.orDie(store.retryAuthorReview(r.id, A, "main", 5, T0 + 1)),
            (retried) => Effect.sync(() => expect(retried).toBe(true)),
          ),
        );
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "not owed",
        review: r.id,
      });
      expect(gh.calls).toEqual(READS);
      const now = Option.getOrThrow(yield* store.review(r.id));
      expect([now.status, now.ends]).toEqual(["pending", 1]);
      expect(yield* store.postsDue).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a post whose GitHub fails", () => {
  it.effect(
    "a thread gone on reopen and on resolve, on a replay of an owed post: skipped, the finding not reopened left without a thread",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([back, fresh]);
        const gh = github({
          threads: whole(),
          errors: {
            "resolve T1 false": new GitHubNotFound({ what: "thread T1" }),
            "resolve T9 true": new GitHubNotFound({ what: "thread T9" }),
          },
        });
        const s = yield* sender(gh);
        gh.cut.at = 1;
        expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("left owed");
        // Its earlier thread not opened again, no reply is written to it.
        expect(gh.calls).toEqual([
          ...READS,
          "resolve T1 false",
          "review aaaaaaa REQUEST_CHANGES 1",
        ]);
        gh.cut.at = undefined;
        gh.calls.length = 0;
        // The replay plans the reopening again: still not opened, still no reply.
        expect(yield* s.sendPost({ review: r.id, end: 1 }, T0 + 2)).toEqual({
          kind: "posted",
          review: r.id,
          skipped: ["reopen T1", "reply 1", "resolve T9"],
        });
        expect(gh.calls).toEqual([
          ...READS,
          ...SENT.filter((c) => c !== "reply 1"),
          "threads 7",
          // Its earlier thread was not opened again: it is no thread of this review's.
          `markThreaded ${r.id} f2`,
          `settle ${r.id} 1`,
        ]);
        const after = Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id));
        expect(after.findings.map((f) => [f.finding.id, f.threaded])).toEqual([
          ["f1", false],
          ["f2", true],
        ]);
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  for (const [kind, finding, status] of [
    [
      "asks a human",
      judged("f1", "The loop never ends", { asked: true, sent_back: false }),
      "asks",
    ],
    ["sent it back", back, "changes"],
  ] as const) {
    it.effect(
      `a thread not opened again, a later step failing once, the replay: no reply in it and no thread of this review's, of a review that ${kind}`,
      () =>
        Effect.gen(function* () {
          const r = yield* ended([finding, fresh], { status });
          const gh = github({
            threads: whole(),
            errors: { "resolve T1 false": new GitHubNotFound({ what: "thread T1" }) },
          });
          const s = yield* sender(gh);
          gh.cut.at = 1;
          expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("left owed");
          gh.cut.at = undefined;
          expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 2)).kind).toBe("posted");
          // Its thread never written to, and still resolved, as GitHub had it.
          expect(gh.calls.filter((c) => c === "reply 1")).toEqual([]);
          expect(gh.state.threads.find((t) => t.id === "T1")).toMatchObject({
            resolved: true,
            comments: [{ body: opener("The loop never ends"), ours: true }],
          });
          // Not its finding's thread: no old resolve answers it, and a finding sent back without a
          // thread is held for a push (the gate's own rule: every one sent back has its thread).
          const after = Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id));
          expect(after.findings.map((f) => [f.finding.id, f.threaded])).toEqual([
            ["f1", false],
            ["f2", true],
          ]);
          expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
        }).pipe(Effect.provide(stores)),
    );
  }

  it.effect(
    "a thread not opened again beside another finding's open thread: that one still replied in, its finding's",
    () =>
      Effect.gen(function* () {
        const held = judged("f4", "The cache is never cleared");
        const r = yield* ended([back, held]);
        const gh = github({
          threads: [
            ...whole().filter((t) => t.id === "T1"),
            {
              id: "T5",
              resolved: false,
              commentId: 5,
              comments: [{ body: opener("The cache is never cleared"), ours: true }],
            },
          ],
          errors: { "resolve T1 false": new GitHubNotFound({ what: "thread T1" }) },
        });
        expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toMatchObject(
          { kind: "posted", skipped: ["reopen T1", "reply 1"] },
        );
        // Only the finding whose thread was not opened again goes without its reply.
        expect(gh.calls.filter((c) => c.startsWith("reply"))).toEqual(["reply 5"]);
        const after = Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id));
        expect(after.findings.map((f) => [f.finding.id, f.threaded])).toEqual([
          ["f1", false],
          ["f4", true],
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a reply GitHub refuses in a thread opened again: skipped, the thread still its finding's",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([back, fresh]);
        const gh = github({
          threads: whole(),
          errors: { "reply 1": new GitHubRefused({ reason: "422" }) },
        });
        expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toMatchObject(
          {
            kind: "posted",
            skipped: ["reply 1"],
          },
        );
        // Opened again, so of this review: only a thread not opened again is left without one.
        const after = Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id));
        expect(after.findings.map((f) => [f.finding.id, f.threaded])).toEqual([
          ["f1", true],
          ["f2", true],
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("a reply's not-found naming another PR: a failure, the post owed", () =>
    Effect.gen(function* () {
      const r = yield* ended([back, fresh]);
      const gh = github({
        threads: whole(),
        errors: { "reply 1": new GitHubNotFound({ what: "pull 8", pr: 8 }) },
      });
      expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
        "left owed",
      );
      expect(gh.calls).toEqual([...READS, "resolve T1 false", "reply 1"]);
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([{ review: r.id, end: 1 }]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("the dismissal's not-found naming this PR: given up, said", () =>
    Effect.gen(function* () {
      const r = yield* ended([ask], { status: "asks" });
      const gh = github({ errors: { dismiss: new GitHubNotFound({ what: "pull 7", pr: 7 }) } });
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "given up",
        review: r.id,
        why: "the PR is gone",
      });
      expect(gh.calls).toEqual([
        ...READS,
        "review aaaaaaa COMMENT 1",
        "markThreaded 1 f3",
        "dismiss 7",
        `settle ${r.id} 1 review-post-given-up`,
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("the PR gone, as GitHub's not-found names it: given up, said", () =>
    Effect.gen(function* () {
      const r = yield* ended([back]);
      const gh = github({ errors: { threads: new GitHubNotFound({ what: "pull 7", pr: 7 }) } });
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "given up",
        review: r.id,
        why: "the PR is gone",
      });
      expect(gh.calls).toEqual(["pull 7", "threads 7", `settle ${r.id} 1 review-post-given-up`]);
      expect(yield* activity).toEqual([
        {
          kind: "review-post-given-up",
          // Its review not known on GitHub: no claim that nothing was posted.
          message: `the post of the review of \`${SHORT}\` was not finished (the PR is gone)`,
          key: postKey(r.id, 1),
        },
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a not-found naming no PR, or another: a failed read, the post owed", () =>
    Effect.gen(function* () {
      const r = yield* ended([back]);
      for (const e of [
        new GitHubNotFound({ what: "files" }),
        new GitHubNotFound({ what: "pull 8", pr: 8 }),
        new GitHubFailed({ reason: "502" }),
      ]) {
        const gh = github({ errors: { "first file": e } });
        const out = yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1);
        expect(out.kind).toBe("left owed");
        expect(gh.calls).toEqual(READS);
      }
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([{ review: r.id, end: 1 }]);
      expect(yield* activity).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a rate limit mid-post: stops it, saying when it lifts; the post owed", () =>
    Effect.gen(function* () {
      const r = yield* ended([back, fresh]);
      const until = DateTime.makeUnsafe(T0 + 60_000);
      const gh = github({
        threads: whole(),
        errors: { "reply 1": new GitHubRateLimited({ until }) },
      });
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "limited",
        review: r.id,
        by: "github",
        until: Option.some(T0 + 60_000),
        // Before its review is posted: not known on GitHub.
        onGitHub: false,
      });
      expect(gh.calls).toEqual([...READS, "resolve T1 false", "reply 1"]);
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([{ review: r.id, end: 1 }]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("the review refused after its fallbacks: given up, said, nothing after it sent", () =>
    Effect.gen(function* () {
      const r = yield* ended([back, fresh]);
      const gh = github({
        threads: whole(),
        errors: { "review aaaaaaa": new GitHubRefused({ reason: "422" }) },
      });
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "given up",
        review: r.id,
        why: "GitHub refused the review",
      });
      expect(gh.calls).toEqual([
        ...READS,
        "resolve T1 false",
        "reply 1",
        "review aaaaaaa REQUEST_CHANGES 1",
        `settle ${r.id} 1 review-post-given-up`,
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a thread gone, or a reply refused: skipped, the rest sent; the same on a replay", () =>
    Effect.gen(function* () {
      const r = yield* ended([back, fresh]);
      for (const e of [
        new GitHubNotFound({ what: "comment 9" }),
        new GitHubRefused({ reason: "422" }),
      ]) {
        const gh = github({ threads: whole(), errors: { "reply 9": e } });
        expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
          kind: "posted",
          review: r.id,
          skipped: ["clear 9"],
        });
        expect(gh.calls).toEqual([
          ...READS,
          ...WRITES.slice(0, 4),
          "reply 9",
          "resolve T9 true",
          "threads 7",
          `markThreaded ${r.id} f1,f2`,
          `settle ${r.id} 1`,
        ]);
      }
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a rate limit on the dismissal: stops the post all the same", () =>
    Effect.gen(function* () {
      const ask = judged("f3", "Is this intended", { asked: true, sent_back: false });
      const r = yield* ended([ask], { status: "asks", asked: ["mona"] });
      const until = DateTime.makeUnsafe(T0 + 60_000);
      const gh = github({ errors: { dismiss: new GitHubRateLimited({ until }) } });
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "limited",
        review: r.id,
        by: "github",
        until: Option.some(T0 + 60_000),
        onGitHub: true,
      });
      expect(gh.calls).toEqual([
        ...READS,
        "review aaaaaaa COMMENT 1",
        "markThreaded 1 f3",
        "dismiss 7",
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("as the Rust: a dismissal that fails is said, and the post goes on", () =>
    Effect.gen(function* () {
      const ask = judged("f3", "Is this intended", { asked: true, sent_back: false });
      const r = yield* ended([ask], { status: "asks" });
      const gh = github({ errors: { dismiss: new GitHubFailed({ reason: "502" }) } });
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "posted",
        review: r.id,
        skipped: ["dismiss"],
      });
      expect(gh.calls).toEqual([
        ...READS,
        "review aaaaaaa COMMENT 1",
        "markThreaded 1 f3",
        "dismiss 7",
        "threads 7",
        `markThreaded ${r.id} f3`,
        `settle ${r.id} 1`,
      ]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("whom a post asks for their review", () => {
  it.effect(
    "never the PR's author; the first fifteen in one request; one refused asked alone, the rest asked; how many were not asked, said",
    () =>
      Effect.gen(function* () {
        expect([REVIEWERS_PER_REQUEST, REVIEWERS_PER_POST]).toEqual([15, 15]);
        const r = yield* ended([ask], { status: "asks", asked: ["ADA", ...many, "octo/ada"] });
        const gh = github({
          refuses: ["u3"],
          errors: { dismiss: new GitHubFailed({ reason: "x" }) },
        });
        const logs: Array<string> = [];
        const out = yield* (yield* sender(gh))
          .sendPost({ review: r.id, end: 1 }, T0 + 1)
          .pipe(
            Effect.provide(
              Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
            ),
          );
        // Said once, with how many and no names.
        const capped = logs.filter((l) => l.includes("asks fewer reviewers than its review named"));
        expect(capped).toHaveLength(1);
        expect(capped[0]).toContain("notAsked=3");
        expect(capped[0]).toContain("level=WARN");
        // Seventeen and a team named: fifteen asked, three not, no name said.
        expect(out).toEqual({
          kind: "posted",
          review: r.id,
          skipped: ["dismiss", "request u3", "request 3 more not asked"],
        });
        const first = many.slice(0, REVIEWERS_PER_POST);
        expect(gh.calls).toEqual([
          ...READS,
          "review aaaaaaa COMMENT 1",
          "markThreaded 1 f3",
          "dismiss 7",
          `request 7 ${first.join(",")}`,
          ...first.map((l) => `request 7 ${l}`),
          "threads 7",
          `markThreaded ${r.id} f3`,
          `settle ${r.id} 1`,
        ]);
        // At most one request, and one more for each alone: sixteen.
        expect(gh.calls.filter((c) => c.startsWith("request")).length).toBe(1 + REVIEWERS_PER_POST);
        expect(gh.state.asked).toEqual(first.filter((l) => l !== "u3"));
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "one who reviewed this head is not asked again, in any case, and is named as skipped",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([ask], { status: "asks", asked: ["mona", "lisa", "octo/team"] });
        // Mona reviewed this head: GitHub no longer shows her as asked.
        const gh = github({ reviewedBy: ["Mona"] });
        expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
          kind: "posted",
          review: r.id,
          skipped: ["request mona: reviewed this head"],
        });
        expect(gh.calls.filter((c) => c.startsWith("request"))).toEqual([
          "request 7 lisa,octo/team",
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "one who approved this head, or asked for changes on it, is not asked again either; one whose review names no state is",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([ask], {
          status: "asks",
          asked: ["alice", "dave", "erin"],
        });
        const gh = github({
          otherReviews: [
            { login: "alice", commitId: A, state: "APPROVED" },
            { login: "dave", commitId: A, state: "CHANGES_REQUESTED" },
            { login: "erin", commitId: A, state: undefined },
          ],
        });
        expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
          kind: "posted",
          review: r.id,
          skipped: ["request alice: reviewed this head", "request dave: reviewed this head"],
        });
        expect(gh.calls.filter((c) => c.startsWith("request"))).toEqual(["request 7 erin"]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("a login matched in any case, whichever side names it in capitals", () =>
    Effect.gen(function* () {
      for (const [asked, reviewed] of [
        ["Mona", "mona"],
        ["mona", "Mona"],
      ] as const)
        yield* Effect.gen(function* () {
          const r = yield* ended([ask], { status: "asks", asked: [asked, "lisa"] });
          const gh = github({ reviewedBy: [reviewed] });
          expect(
            yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1),
            asked,
          ).toEqual({
            kind: "posted",
            review: r.id,
            skipped: [`request ${asked}: reviewed this head`],
          });
          expect(
            gh.calls.filter((c) => c.startsWith("request")),
            asked,
          ).toEqual(["request 7 lisa"]);
        }).pipe(Effect.provide(stores));
    }),
  );

  it.effect(
    "the PR's author, or one asked already, who also reviewed this head is left out for that, not as reviewed",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([ask], { status: "asks", asked: ["ada", "lisa", "mona"] });
        const gh = github({ requested: ["lisa"], reviewedBy: ["Ada", "lisa"] });
        expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
          kind: "posted",
          review: r.id,
          skipped: [],
        });
        expect(gh.calls.filter((c) => c.startsWith("request"))).toEqual(["request 7 mona"]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "one who reviewed an earlier head only, or whose review of this head is pending or dismissed, is asked",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([ask], {
          status: "asks",
          asked: ["alice", "dave", "erin"],
        });
        const gh = github({
          otherReviews: [
            { login: "alice", commitId: "c".repeat(40), state: "COMMENTED" },
            { login: "dave", commitId: A, state: "DISMISSED" },
            { login: "erin", commitId: A, state: "PENDING" },
          ],
        });
        expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
          kind: "posted",
          review: r.id,
          skipped: [],
        });
        expect(gh.calls.filter((c) => c.startsWith("request"))).toEqual([
          "request 7 alice,dave,erin",
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("those who reviewed take none of GitHub's fifteen: one more is still asked", () =>
    Effect.gen(function* () {
      const reviewers = Array.from({ length: REVIEWERS_PER_POST }, (_, n) => `r${n}`);
      const r = yield* ended([ask], { status: "asks", asked: [...reviewers, "newbie"] });
      const gh = github({ reviewedBy: reviewers });
      yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1);
      expect(gh.calls.filter((c) => c.startsWith("request"))).toEqual(["request 7 newbie"]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("those the PR already asks for a review are not asked again", () =>
    Effect.gen(function* () {
      const r = yield* ended([ask], { status: "asks", asked: ["mona", "lisa", "octo/team"] });
      const gh = github({ requested: ["Mona"] });
      expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
        "posted",
      );
      // A team is asked again: the PR's read shows people alone.
      expect(gh.calls.filter((c) => c.startsWith("request"))).toEqual(["request 7 lisa,octo/team"]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("the PR's author gone: no one is taken for them, all are asked", () =>
    Effect.gen(function* () {
      const r = yield* ended([ask], { status: "asks", asked: ["ada", "mona"] });
      const gh = github({ author: Option.none() });
      expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
        "posted",
      );
      expect(gh.calls).toEqual([
        ...READS,
        "review aaaaaaa COMMENT 1",
        "markThreaded 1 f3",
        "dismiss 7",
        "request 7 ada,mona",
        "threads 7",
        `markThreaded ${r.id} f3`,
        `settle ${r.id} 1`,
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("one asked alone and refused: one request, skipped, said", () =>
    Effect.gen(function* () {
      const r = yield* ended([ask], { status: "asks", asked: ["mona"] });
      const gh = github({ refuses: ["mona"] });
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const out = yield* (yield* sender(gh))
        .sendPost({ review: r.id, end: 1 }, T0 + 1)
        .pipe(Effect.provide(logged));
      expect(out).toEqual({ kind: "posted", review: r.id, skipped: ["request mona"] });
      expect(gh.calls).toEqual([
        ...READS,
        "review aaaaaaa COMMENT 1",
        "markThreaded 1 f3",
        "dismiss 7",
        "request 7 mona",
        "threads 7",
        `markThreaded ${r.id} f3`,
        `settle ${r.id} 1`,
      ]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("a step of a review's post is skipped");
      expect(logs[0]).toContain("request mona");
    }).pipe(Effect.provide(stores)),
  );

  it.effect("a rate limit while each is asked alone: stops the post", () =>
    Effect.gen(function* () {
      const r = yield* ended([ask], { status: "asks", asked: ["mona", "u3"] });
      const until = DateTime.makeUnsafe(T0 + 60_000);
      const gh = github({
        refuses: ["u3"],
        errors: { "request 7 mona": new GitHubRateLimited({ until }) },
      });
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "limited",
        review: r.id,
        by: "github",
        until: Option.some(T0 + 60_000),
        onGitHub: true,
      });
      expect(gh.calls).toEqual([
        ...READS,
        "review aaaaaaa COMMENT 1",
        "markThreaded 1 f3",
        "dismiss 7",
        "request 7 mona,u3",
        "request 7 mona",
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a person's answer approving it landing during the reads: no one asked, nothing opened",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([ask], { status: "asks", asked: ["mona"] });
        const store = yield* Store.ReviewStore;
        const gh = github({});
        const firstFile = gh.deps.firstFile;
        gh.deps.firstFile = (pr) =>
          Effect.tap(firstFile(pr), () =>
            Effect.orDie(
              store.answerReview(
                r.id,
                { answers: new Map(), by: "mona", note: "", status: "approved" },
                T0 + 1,
              ),
            ),
          );
        expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
          "posted",
        );
        expect(Option.getOrThrow(yield* store.review(r.id)).answeredBy).toEqual(
          Option.some("mona"),
        );
        expect(gh.calls.some((c) => c.startsWith("request"))).toBe(false);
        // Approved by its answer, nothing of it holds the PR: no thread is opened for a human.
        expect(gh.calls).toEqual([...READS, "dismiss 7", "threads 7", `settle ${r.id} 1`]);
      }).pipe(Effect.provide(stores)),
  );
});

describe("the posts owed, in a pass", () => {
  /** The pass's posts over `gh`: each post's time owed read from its end's line, each try kept. */
  const posts = (
    gh: ReturnType<typeof github>,
    failSettles = 0,
    failTried = false,
    over?: Store.ReviewStore["Service"],
    /**
     * Its mark failing in the store; settled by another pass just before it; each mark asked;
     * `only`, these for that review alone.
     */
    mark: {
      readonly fails?: boolean;
      readonly settledFirst?: number;
      readonly asked?: Array<number>;
      readonly only?: number;
    } = {},
  ) =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      return sendDue(
        {
          postsDue: store.postsDue,
          owedSince: (due) => repo.recordedAt(endKey(due.review, due.end)),
          tried: (due, now) =>
            Effect.andThen(
              Effect.sync(() => gh.calls.push(`tried ${due.review} ${due.end}`)),
              failTried
                ? Effect.fail(new Error("the store is full"))
                : store.postTried(due.review, due.end, now),
            ),
          begun: (due) =>
            Effect.gen(function* () {
              mark.asked?.push(due.review);
              if (mark.only !== undefined && mark.only !== due.review)
                return yield* store.postBegun(due.review, due.end);
              if (mark.fails === true) return yield* Effect.fail(new Error("the store is full"));
              if (mark.settledFirst !== undefined)
                yield* store.postDone(due.review, due.end, mark.settledFirst);
              return yield* store.postBegun(due.review, due.end);
            }),
        },
        yield* sender(gh, failSettles, over),
      );
    });
  const NOW = T0 + 2 * POST_OWED_MS;
  const MIN = POST_RETRY_MS;
  /** A finding of its own for each PR: the fake's threads are one list. */
  const of = (pr: number) => judged(`f${pr}`, `A finding on ${pr}`);
  const sent = (pr: number, id: number) => [
    `pull ${pr}`,
    `threads ${pr}`,
    `reviews ${pr}`,
    `first file ${pr}`,
    "review aaaaaaa REQUEST_CHANGES 1",
    `markThreaded ${id} f${pr}`,
    `threads ${pr}`,
    `markThreaded ${id} f${pr}`,
    `settle ${id} 1`,
  ];
  const READ = (pr: number) => [`pull ${pr}`, `threads ${pr}`, `reviews ${pr}`, `first file ${pr}`];

  it.effect(
    "a PR no longer told to merge, closed, unlabeled or in no lane: nothing sent, its post settled, said once",
    () =>
      Effect.gen(function* () {
        for (const status of ["changes", "asks", "approved", "failed"] as const)
          yield* Effect.gen(function* () {
            const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000, status });
            const gh = github({ queued: false });
            expect(yield* (yield* posts(gh))(NOW), status).toEqual([
              { kind: "dropped", review: r.id },
            ]);
            // Read the PR, then settled: no write to GitHub.
            expect(gh.calls, status).toEqual(["pull 7", `settle ${r.id} 1 review-post-dropped`]);
            expect(yield* (yield* Store.ReviewStore).postsDue, status).toEqual([]);
            expect((yield* activity).at(-1), status).toEqual({
              kind: "review-post-dropped",
              message: `the post of the review of \`aaaaaaa\` was not finished (its PR is no longer in the queue)`,
              key: postKey(r.id, 1),
            });
            // Not owed again: a later pass sends nothing.
            expect(yield* (yield* posts(gh))(NOW + MIN), status).toEqual([]);
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "a PR merging into another branch than its review was made for: nothing sent, its post dropped, said once",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
        const gh = github({ trunk: "release" });
        expect(yield* (yield* posts(gh))(NOW)).toEqual([{ kind: "dropped", review: r.id }]);
        // Read the PR, then settled: not even whether it is told to merge.
        expect(gh.calls).toEqual(["pull 7", `settle ${r.id} 1 review-post-dropped`]);
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
        expect((yield* activity).at(-1)).toEqual({
          kind: "review-post-dropped",
          message:
            "the post of the review of `aaaaaaa` was not finished (its PR merges into another branch than its review was made for)",
          key: postKey(r.id, 1),
        });
        // Dropped, not given up: owed again once the PR is back on that branch at this head.
        expect(Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id)).postEnded).toBe(
          "dropped",
        );
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a PR no longer told to merge whose head also moved, or a fork: dropped, its head not read",
    () =>
      Effect.gen(function* () {
        for (const o of [{ head: "f".repeat(40) }, { fork: true }])
          yield* Effect.gen(function* () {
            const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
            const gh = github({ queued: false, ...o });
            expect(yield* (yield* posts(gh))(NOW), JSON.stringify(o)).toEqual([
              { kind: "dropped", review: r.id },
            ]);
            expect(
              gh.calls.filter((c) => c.startsWith("pull head")),
              JSON.stringify(o),
            ).toEqual([]);
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "a PR no longer told to merge, its post settled by another pass meanwhile: not owed, not dropped again",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
        const store = yield* Store.ReviewStore;
        const gh = github({ queued: false, duringTold: store.postDone(r.id, 1, NOW) });
        expect(yield* (yield* posts(gh))(NOW)).toEqual([{ kind: "not owed", review: r.id }]);
        expect((yield* activity).map((e) => e.kind)).not.toContain("review-post-dropped");
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a dropped post leaves its review as it concluded: its status and findings kept, nothing owed",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
        yield* (yield* posts(github({ queued: false })))(NOW);
        const back = Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id));
        expect([back.status, back.findings.length]).toEqual(["changes", 1]);
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "owed past its bound and never tried: given up without a request; at its bound, its one try is made",
    () =>
      Effect.gen(function* () {
        const late = yield* ended([of(7)], {
          pr: 7 as PrNumber,
          said: NOW - POST_OWED_MS - 60 * 60_000,
        });
        const gh = github({});
        expect(yield* (yield* posts(gh))(NOW)).toEqual([
          { kind: "given up", review: late.id, why: OWED_PAST_BOUND },
        ]);
        expect(gh.calls).toEqual([`settle ${late.id} 1 review-post-given-up`]);
        expect((yield* activity).at(-1)?.message).toBe(
          `the post of the review of \`aaaaaaa\` was not finished (${OWED_PAST_BOUND})`,
        );
        expect(OWED_PAST_BOUND).toBe("it was owed past 24 hours, never tried");
        // At its very bound, never tried: tried, and sent.
        const at = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - POST_OWED_MS });
        const later = github({});
        expect(yield* (yield* posts(later))(NOW)).toEqual([
          { kind: "posted", review: at.id, skipped: [] },
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "owed past its bound and never tried, its give-up not kept by the store: owed still, due again a minute on",
    () =>
      Effect.gen(function* () {
        const late = yield* ended([of(7)], {
          pr: 7 as PrNumber,
          said: NOW - POST_OWED_MS - 60 * 60_000,
        });
        const gh = github({});
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        const out = yield* (yield* posts(gh, 1))(NOW).pipe(Effect.provide(logged));
        expect(out).toEqual([
          { kind: "failed", review: late.id, why: expect.any(String), next: NOW + MIN },
        ]);
        // Said in the log, naming the post.
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain("a review's post could not be given up: it stays owed");
        expect(logs[0]).toContain(`review=${late.id}`);
        expect(logs[0]).toContain("end=1");
        expect(gh.calls.filter((c) => !c.startsWith("settle"))).toEqual([]);
        expect((yield* (yield* Store.ReviewStore).postsDue).map((p) => p.review)).toEqual([
          late.id,
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "one post given up untried, or whose mark fails, or whose mark is answered not kept: the next post in the pass is still sent",
    () =>
      Effect.gen(function* () {
        for (const first of [
          "untried past its bound",
          "its mark failing",
          "its mark not kept",
        ] as const)
          yield* Effect.gen(function* () {
            const a = yield* ended([of(7)], {
              pr: 7 as PrNumber,
              said:
                first === "untried past its bound"
                  ? NOW - POST_OWED_MS - 60 * 60_000
                  : NOW - 30_000,
            });
            const b = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - 20_000 });
            const gh = github({});
            const mark =
              first === "its mark failing"
                ? { fails: true, only: a.id }
                : first === "its mark not kept"
                  ? { settledFirst: NOW - 1, only: a.id }
                  : {};
            const out = yield* (yield* posts(gh, 0, false, undefined, mark))(NOW);
            expect(
              out.map((o) => [o.review, o.kind]),
              first,
            ).toEqual([
              [
                a.id,
                first === "untried past its bound"
                  ? "given up"
                  : first === "its mark failing"
                    ? "failed"
                    : "not owed",
              ],
              [b.id, "posted"],
            ]);
            expect(gh.calls.filter((c) => c.endsWith(" 8")).length, first).toBeGreaterThan(0);
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "a post on GitHub in part when its PR left: dropped, owed again, then finished from what GitHub shows, its review written once",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
        // Its review written, the read of its threads after it fails: left owed, on GitHub.
        const o: { nth: Record<string, ReadonlyMap<number, unknown>>; queued: boolean } = {
          nth: { "threads 7": new Map([[2, new Error("GitHub is down")]]) },
          queued: true,
        };
        const gh = github(o);
        expect((yield* (yield* posts(gh))(NOW))[0]).toMatchObject({
          kind: "left owed",
          onGitHub: true,
        });
        // Its PR out of the queue at its next try: dropped, how it ended kept.
        o.queued = false;
        expect(yield* (yield* posts(gh))(NOW + 10 * MIN)).toEqual([
          { kind: "dropped", review: r.id },
        ]);
        expect(Option.getOrThrow(yield* store.review(r.id)).postEnded).toBe("dropped");
        // Back on its head: owed again, its round and when listed with it, untried and unbegun.
        expect(yield* store.reowePost(r.id, NOW + 20 * MIN)).toBe(true);
        expect(yield* store.postsDue).toEqual([
          { review: r.id, end: 1, round: 1, owedAt: NOW + 20 * MIN },
        ]);
        o.queued = true;
        expect(yield* (yield* posts(gh))(NOW + 20 * MIN)).toEqual([
          { kind: "posted", review: r.id, skipped: [] },
        ]);
        expect(gh.calls.filter((c) => c.startsWith("review aaaaaaa"))).toHaveLength(1);
        expect(Option.getOrThrow(yield* store.review(r.id)).postEnded).toBeUndefined();
        expect(yield* store.postsDue).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("a later end's post dropped: settled for that end, kept as dropped", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const r = yield* ended([], { pr: 7 as PrNumber, status: "failed", said: NOW - 30_000 });
      // Retried by its author and ended again: its post owed for its second end.
      expect(yield* store.retryAuthorReview(r.id, A, "main", 5, NOW - 20_000)).toBe(true);
      const c = Option.getOrThrow(yield* store.claimReview(600_000, NOW - 20_000));
      expect(
        yield* store.concludeReview(
          c.id,
          { kind: "claim", claim: c.claim },
          {
            kind: "done",
            done: {
              status: "changes",
              error: Option.none(),
              refused: false,
              ranOut: Option.none(),
              summary: "s",
              findings: [of(7)],
              asked: [],
            },
            settles: [],
          },
          NOW - 10_000,
        ),
      ).toBe(true);
      expect(yield* store.postsDue).toEqual([{ review: r.id, end: 2 }]);
      expect(yield* (yield* posts(github({ queued: false })))(NOW)).toEqual([
        { kind: "dropped", review: r.id },
      ]);
      expect(yield* store.postsDue).toEqual([]);
      expect(Option.getOrThrow(yield* store.review(r.id)).postEnded).toBe("dropped");
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a post owed again and dropped again: said under its round's key; at its last round, given up",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
        const out = github({ queued: false });
        yield* (yield* posts(out))(NOW);
        for (let round = 1; round <= Store.MAX_POST_ROUNDS; round++) {
          expect(yield* store.reowePost(r.id, NOW + round * MIN), `${round}`).toBe(true);
          yield* (yield* posts(out))(NOW + round * MIN);
          expect((yield* activity).at(-1)?.key, `${round}`).toBe(postKey(r.id, 1, round));
        }
        // The drop at its last round gives it up: owed no more however often its PR comes back.
        expect(Option.getOrThrow(yield* store.review(r.id)).postEnded).toBe("given_up");
        expect(yield* store.reowePost(r.id, NOW + 60 * MIN)).toBe(false);
        expect((yield* activity).filter((e) => e.kind === "review-post-dropped")).toHaveLength(
          Store.MAX_POST_ROUNDS + 1,
        );
        expect(postKey(r.id, 1, 0)).toBe(`review-post:${r.id}:end:1`);
        expect(postKey(r.id, 1, 2)).toBe(`review-post:${r.id}:end:1:round:2`);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "given up, untried or after its review was written: kept as given up either way, for its author to owe it again",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        // Owed past its bound and never tried: given up, unposted.
        const late = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS - MIN });
        yield* (yield* posts(github({})))(NOW);
        expect(Option.getOrThrow(yield* store.review(late.id)).postEnded).toBe("given_up");
        // Its review written, then GitHub refusing what follows past its bound: given up all the
        // same, a post owed again finishing from what GitHub shows.
        const posted = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - 30_000 });
        const down = new GitHubFailed({ reason: "502" });
        const gh = github({
          nth: { "threads 8": new Map([2, 3, 4, 5, 6].map((n) => [n, down] as const)) },
        });
        expect((yield* (yield* posts(gh))(NOW))[0]).toMatchObject({ kind: "left owed" });
        const given = yield* (yield* posts(gh))(NOW - 30_000 + POST_OWED_MS + MIN);
        expect(given[0]?.kind).toBe("given up");
        expect(Option.getOrThrow(yield* store.review(posted.id)).postEnded).toBe("given_up");
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a try begun before its bound and held by the budget, healthy at the next wake past it: sent",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const errors: Record<string, unknown> = { "pull 7": new GitHubBudgetExceeded(400) };
        const gh = github({ errors });
        expect((yield* (yield* posts(gh))(NOW - 10_000))[0]?.kind).toBe("limited");
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([
          { review: r.id, end: 1, begun: true },
        ]);
        delete errors["pull 7"];
        expect(yield* (yield* posts(gh))(NOW + 50_000)).toEqual([
          { kind: "posted", review: r.id, skipped: [] },
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "begun after the wake's earlier work, held by the budget before its bound and past it: spared until twice its day",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const gh = github({ errors: { "pull 7": new GitHubBudgetExceeded(400) } });
        const limited = {
          kind: "limited",
          review: r.id,
          by: "budget",
          until: Option.none(),
          onGitHub: false,
        };
        for (const now of [NOW - 10_000, NOW + 50_000]) {
          yield* spentBy(399);
          expect(yield* (yield* posts(gh))(now), `${now}`).toEqual([limited]);
        }
        expect((yield* activity).map((e) => e.kind)).not.toContain("review-post-given-up");
        yield* spentBy(399);
        expect(yield* (yield* posts(gh))(NOW + POST_OWED_MS)).toEqual([
          { kind: "given up", review: r.id, why: BUDGET_HELD_POST, limited: Option.none() },
        ]);
        expect(Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id)).postEnded).toBe(
          "given_up",
        );
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a try begun before its bound and held by GitHub's limit, healthy as it lifts past the bound: sent",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const errors: Record<string, unknown> = {
          "pull 7": new GitHubRateLimited({ until: DateTime.makeUnsafe(NOW + 5_000) }),
        };
        const gh = github({ errors });
        expect((yield* (yield* posts(gh))(NOW - 10_000))[0]?.kind).toBe("limited");
        delete errors["pull 7"];
        expect(yield* (yield* posts(gh))(NOW + 5_000)).toEqual([
          { kind: "posted", review: r.id, skipped: [] },
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "its review written before its bound, what follows held by GitHub's limit past it: given up as posted, the limit told",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const lifts = NOW + 5_000;
        const later = NOW + 65_000;
        const gh = github({
          nth: {
            "threads 7": new Map([
              [2, new GitHubRateLimited({ until: DateTime.makeUnsafe(lifts) })],
              [4, new GitHubRateLimited({ until: DateTime.makeUnsafe(later) })],
            ]),
          },
        });
        const first = (yield* (yield* posts(gh))(NOW - 10_000))[0];
        expect(first).toMatchObject({ kind: "limited", onGitHub: true });
        expect(yield* (yield* posts(gh))(lifts)).toEqual([
          { kind: "given up", review: r.id, why: LIMITS_HELD_POST, limited: Option.some(later) },
        ]);
        expect((yield* activity).at(-1)?.message).toBe(
          `the review of \`aaaaaaa\` was posted; what followed it was not finished (${LIMITS_HELD_POST})`,
        );
        // On GitHub in part, given up all the same: kept as given up, for its author to owe again.
        expect(Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id)).postEnded).toBe(
          "given_up",
        );
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "its try's mark not kept by the store: nothing sent, said, owed still, tried again a minute on however long owed",
    () =>
      Effect.gen(function* () {
        // Owed five hours: a minute on, not five hours as a try left owed would wait.
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 5 * 60 * MIN });
        const gh = github({});
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        expect(
          yield* (yield* posts(gh, 0, false, undefined, { fails: true }))(NOW).pipe(
            Effect.provide(logged),
          ),
        ).toEqual([{ kind: "failed", review: r.id, why: expect.any(String), next: NOW + MIN }]);
        expect(gh.calls).toEqual([]);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain("a review's post's try could not be begun: it stays owed");
        expect(logs[0]).toContain(`review=${r.id}`);
        expect(logs[0]).toContain("end=1");
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([{ review: r.id, end: 1 }]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "its try's mark answered not kept, another pass having settled the post: not owed, nothing read or sent",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
        const gh = github({});
        expect(
          yield* (yield* posts(gh, 0, false, undefined, { settledFirst: NOW - 1 }))(NOW),
        ).toEqual([{ kind: "not owed", review: r.id }]);
        expect(gh.calls).toEqual([]);
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("its try marked once: a try begun is not marked again", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
      const errors: Record<string, unknown> = { "pull 7": new Error("GitHub is down") };
      const gh = github({ errors });
      const asked: Array<number> = [];
      // Failed on its first try: marked once.
      expect((yield* (yield* posts(gh, 0, false, undefined, { asked }))(NOW))[0]?.kind).toBe(
        "failed",
      );
      expect(asked).toEqual([r.id]);
      // Its next try, begun already, a store refusing every mark: tried, not marked again.
      delete errors["pull 7"];
      const next = (yield* store.postsDue)[0];
      expect(next).toMatchObject({ review: r.id, end: 1, begun: true });
      expect(
        yield* (yield* posts(gh, 0, false, undefined, { fails: true, asked }))(NOW + 60 * MIN),
      ).toEqual([{ kind: "posted", review: r.id, skipped: [] }]);
      expect(asked).toEqual([r.id]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "unlike main on purpose: a post starved behind one that takes every wake's budget, its bound passed untried, is given up without a request",
    () =>
      Effect.gen(function* () {
        const first = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 60_000 });
        const second = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - 50_000 });
        const errors: Record<string, unknown> = { "pull 7": new GitHubBudgetExceeded(400) };
        const gh = github({ errors });
        // The first takes the wake's budget: the second is not reached.
        expect((yield* (yield* posts(gh))(NOW))[0]?.kind).toBe("limited");
        expect(gh.calls).not.toContain("pull 8");
        // The first goes through a day on; the second, never tried, past its bound: given up.
        delete errors["pull 7"];
        const after = NOW - 50_000 + POST_OWED_MS + 1;
        expect(yield* (yield* posts(gh))(after)).toEqual([
          { kind: "posted", review: first.id, skipped: [] },
          { kind: "given up", review: second.id, why: OWED_PAST_BOUND },
        ]);
        expect(gh.calls.filter((c) => c.endsWith(" 8"))).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "unlike the Rust on purpose: a post GitHub failed is kept owed and tried again, here within its day",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
        const errors: Record<string, unknown> = {
          "threads 7": new GitHubFailed({ reason: "502 Bad Gateway" }),
        };
        const gh = github({ errors });
        expect((yield* (yield* posts(gh))(NOW))[0]?.kind).toBe("left owed");
        delete errors["threads 7"];
        // Tried at its next try, as the Rust, which posts once and only logs a failure, does not.
        expect(yield* (yield* posts(gh))(NOW + MIN)).toEqual([
          { kind: "posted", review: r.id, skipped: [] },
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "sends those with a time owed first, longest first, ties by review; then those with none, by review",
    () =>
      Effect.gen(function* () {
        const a = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
        const b = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - 90_000 });
        const c = yield* ended([of(9)], { pr: 9 as PrNumber });
        const d = yield* ended([of(10)], { pr: 10 as PrNumber, said: NOW - 30_000 });
        // Its end said by a clock ahead of this one: a time owed all the same.
        const e = yield* ended([of(11)], { pr: 11 as PrNumber, said: NOW + 5_000 });
        const f = yield* ended([of(12)], { pr: 12 as PrNumber });
        const gh = github({});
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        const out = yield* (yield* posts(gh))(NOW).pipe(Effect.provide(logged));
        const order = [b, a, d, e, c, f];
        expect(out).toEqual(order.map((r) => ({ kind: "posted", review: r.id, skipped: [] })));
        expect(gh.calls).toEqual([
          ...sent(8, b.id),
          ...sent(7, a.id),
          ...sent(10, d.id),
          ...sent(11, e.id),
          ...sent(9, c.id),
          ...sent(12, f.id),
        ]);
        // One with no line of its end is tried as owed since now, and said, naming it.
        expect(logs).toHaveLength(2);
        for (const [n, r] of [c, f].entries()) {
          expect(logs[n]).toContain(
            "a post owed has no line of its end: it is tried as owed since now",
          );
          expect(logs[n]).toContain(`review=${r.id}`);
          expect(logs[n]).toContain("end=1");
        }
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "left owed: its try kept, said, and its next try answered; not tried again before it",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 40 * MIN });
        const gh = github({ errors: { "first file 7": new GitHubFailed({ reason: "502" }) } });
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        const pass = yield* posts(gh);
        // Owed 40 minutes at its try: next 40 minutes on.
        expect(yield* pass(NOW).pipe(Effect.provide(logged))).toEqual([
          { kind: "left owed", review: r.id, why: "502", onGitHub: false, next: NOW + 40 * MIN },
        ]);
        expect(gh.calls).toEqual([...READ(7), `tried ${r.id} 1`]);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain("a review's post is left owed");
        expect(logs[0]).toContain(`review=${r.id}`);
        expect(logs[0]).toContain("end=1");
        expect(logs[0]).toContain("why=502");
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([
          { review: r.id, end: 1, triedAt: NOW, begun: true },
        ]);
        gh.calls.length = 0;
        expect(yield* pass(NOW + 40 * MIN - 1)).toEqual([
          { kind: "waiting", review: r.id, until: NOW + 40 * MIN },
        ]);
        expect(gh.calls).toEqual([]);
        // Due: tried again; owed 80 minutes at this try, 80 on.
        expect(yield* pass(NOW + 40 * MIN)).toEqual([
          { kind: "left owed", review: r.id, why: "502", onGitHub: false, next: NOW + 120 * MIN },
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it("is next after as long as it was owed at its try, a minute at least but never past its bound; past it, a minute on", () => {
    const S = 1_000_000;
    expect([MIN, POST_OWED_MS]).toEqual([60_000, 24 * 60 * 60 * 1000]);
    // Tried as soon as it was owed, or with its end said by a clock ahead: a minute on.
    expect(nextTry(S, S)).toBe(S + MIN);
    expect(nextTry(S, S - 5_000)).toBe(S - 5_000 + MIN);
    expect(nextTry(S, S + MIN)).toBe(S + 2 * MIN);
    expect(nextTry(S, S + 40 * MIN)).toBe(S + 80 * MIN);
    // Past half its bound: its bound.
    expect(nextTry(S, S + 17 * 60 * MIN)).toBe(S + POST_OWED_MS);
    // Tried 30 seconds before its bound: the minute gives way, next at the bound.
    expect(nextTry(S, S + POST_OWED_MS - 30_000)).toBe(S + POST_OWED_MS);
    // Tried at or past it (the store failed on its last try, or refused its give-up): a minute on.
    expect(nextTry(S, S + POST_OWED_MS)).toBe(S + POST_OWED_MS + MIN);
    expect(nextTry(S, S + POST_OWED_MS + 5 * MIN)).toBe(S + POST_OWED_MS + 6 * MIN);
  });

  it.effect("owed its bound: one last try; left owed by it, given up, said", () =>
    Effect.gen(function* () {
      const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
      const gh = github({ errors: { "first file 7": new GitHubFailed({ reason: "502" }) } });
      expect(yield* (yield* posts(gh))(NOW)).toEqual([
        { kind: "given up", review: r.id, why: "24 hours passed" },
      ]);
      expect(gh.calls).toEqual([...READ(7), `settle ${r.id} 1 review-post-given-up`]);
      expect((yield* activity).at(-1)).toEqual({
        kind: "review-post-given-up",
        message: "the post of the review of `aaaaaaa` was not finished (24 hours passed)",
        key: postKey(r.id, 1),
      });
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("owed its bound, held by limits on its last try: given up, said, the limit told", () =>
    Effect.gen(function* () {
      const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
      const until = DateTime.makeUnsafe(NOW + 60_000);
      const gh = github({ errors: { "threads 7": new GitHubRateLimited({ until }) } });
      expect(yield* (yield* posts(gh))(NOW)).toEqual([
        {
          kind: "given up",
          review: r.id,
          why: LIMITS_HELD_POST,
          limited: Option.some(NOW + 60_000),
        },
      ]);
      expect(LIMITS_HELD_POST).toBe("GitHub's rate limits held it for 24 hours");
      expect((yield* activity).at(-1)).toEqual({
        kind: "review-post-given-up",
        message:
          "the post of the review of `aaaaaaa` was not finished (GitHub's rate limits held it for 24 hours)",
        key: postKey(r.id, 1),
      });
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
      // Before its bound, a limit gives up nothing: owed still, limited.
      const early = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - POST_OWED_MS + 1 });
      const held = github({ errors: { "threads 8": new GitHubRateLimited({ until }) } });
      expect(yield* (yield* posts(held))(NOW)).toEqual([
        {
          kind: "limited",
          review: early.id,
          by: "github",
          until: Option.some(NOW + 60_000),
          onGitHub: false,
        },
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("owed its bound, held by limits after its review was posted: said as posted", () =>
    Effect.gen(function* () {
      const ask = judged("f3", "Is this intended", { asked: true, sent_back: false });
      const r = yield* ended([ask], {
        status: "asks",
        asked: ["mona"],
        pr: 7 as PrNumber,
        said: NOW - POST_OWED_MS,
      });
      const until = DateTime.makeUnsafe(NOW + 60_000);
      const gh = github({ errors: { dismiss: new GitHubRateLimited({ until }) } });
      expect(yield* (yield* posts(gh))(NOW)).toEqual([
        {
          kind: "given up",
          review: r.id,
          why: LIMITS_HELD_POST,
          limited: Option.some(NOW + 60_000),
        },
      ]);
      // Known on GitHub, as the try that met the limit knew: the line says it was posted.
      expect((yield* activity).at(-1)).toEqual({
        kind: "review-post-given-up",
        message:
          "the review of `aaaaaaa` was posted; what followed it was not finished (GitHub's rate limits held it for 24 hours)",
        key: postKey(r.id, 1),
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "owed its bound, held by limits, the store failing to give it up: owed, the limit still told",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const until = DateTime.makeUnsafe(NOW + 60_000);
        const gh = github({ errors: { "threads 7": new GitHubRateLimited({ until }) } });
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        const sent = yield* posts(gh, 1);
        // The pass over it: the worker and the conclusion's own ends never reached.
        const out = yield* pass(
          {
            take: () => Effect.die("no take past a limit"),
          } as unknown as ReturnType<typeof worker>,
          {
            concludeDue: () => Effect.succeed([]),
            concludeOwn: () => Effect.die("no end past a limit"),
          } as unknown as ReturnType<typeof conclusion>,
          sent,
        )(NOW).pipe(Effect.provide(logged));
        expect(out.posts).toEqual([
          {
            kind: "limited",
            review: r.id,
            by: "github",
            until: Option.some(NOW + 60_000),
            onGitHub: false,
          },
        ]);
        expect(out.limited).toEqual(Option.some(NOW + 60_000));
        expect(nextPass(out, Option.none(), NOW)).toEqual({ kind: "at", at: NOW + 60_000 });
        expect((yield* (yield* Store.ReviewStore).postsDue).map((p) => p.review)).toEqual([r.id]);
        expect(logs.filter((l) => l.includes("could not be given up: it stays owed"))).toHaveLength(
          1,
        );
      }).pipe(Effect.provide(stores)),
  );

  /** A pass over `sent` alone: the worker and the conclusion's own ends never reached. */
  const postsOnly = (
    sent: (now: number) => Effect.Effect<ReadonlyArray<PostOutcome>, unknown>,
    logs: Array<string>,
  ) =>
    pass(
      { take: () => Effect.die("no take past a limit") } as unknown as ReturnType<typeof worker>,
      {
        concludeDue: () => Effect.succeed([]),
        concludeOwn: () => Effect.die("no end past a limit"),
      } as unknown as ReturnType<typeof conclusion>,
      sent,
    )(NOW).pipe(
      Effect.provide(
        Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
      ),
    );

  it.effect(
    "owed its bound, given up on a limit, a second post owed: the second untouched, the pass stopped, the wake at the limit's time",
    () =>
      Effect.gen(function* () {
        const until = NOW + 60_000;
        for (const [limit, held, next, why] of [
          [
            new GitHubRateLimited({ until: DateTime.makeUnsafe(until) }),
            Option.some(until),
            until,
            LIMITS_HELD_POST,
          ],
          [new GitHubBudgetExceeded(400), Option.none(), NOW + LIMIT_UNTOLD_MS, BUDGET_HELD_POST],
        ] as const)
          yield* Effect.gen(function* () {
            const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
            const second = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - 1 });
            const gh = github({ errors: { "threads 7": limit } });
            const logs: Array<string> = [];
            const out = yield* postsOnly(yield* posts(gh), logs);
            expect(out.posts).toEqual([{ kind: "given up", review: r.id, why, limited: held }]);
            expect((yield* activity).at(-1)?.message).toBe(
              `the post of the review of \`aaaaaaa\` was not finished (${why})`,
            );
            expect(out.limited).toEqual(held);
            expect(nextPass(out, Option.none(), NOW)).toEqual({ kind: "at", at: next });
            expect(gh.calls).toEqual([
              ...READ(7).slice(0, 2),
              `settle ${r.id} 1 review-post-given-up`,
            ]);
            expect((yield* (yield* Store.ReviewStore).postsDue).map((p) => p.review)).toEqual([
              second.id,
            ]);
            expect(logs.filter((l) => l.includes("level=WARN"))).toEqual([]);
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "the budget spent at every try for a day, then at its bound: given up, saying MergeLoop's own budget held it, never GitHub",
    () =>
      Effect.gen(function* () {
        expect(BUDGET_HELD_POST).toBe(
          "MergeLoop's own request budget for one wake held it for 24 hours",
        );
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const gh = github({ errors: { "threads 7": new GitHubBudgetExceeded(400) } });
        // Each call a wake of its own, begun on a fresh budget.
        const at = (t: number) =>
          Effect.andThen(
            spentBy(0),
            Effect.flatMap(posts(gh), (sent) => sent(t)),
          );
        // Before its bound: owed, nothing said.
        for (const t of [NOW - POST_OWED_MS + 1, NOW - 1])
          expect(yield* at(t), `${t}`).toEqual([
            { kind: "limited", review: r.id, by: "budget", until: Option.none(), onGitHub: false },
          ]);
        expect((yield* activity).map((e) => e.kind)).not.toContain("review-post-given-up");
        expect(yield* at(NOW)).toEqual([
          { kind: "given up", review: r.id, why: BUDGET_HELD_POST, limited: Option.none() },
        ]);
        const said = (yield* activity).at(-1);
        expect(said?.kind).toBe("review-post-given-up");
        expect(said?.message).toContain("MergeLoop's own request budget for one wake");
        expect(said?.message).not.toContain("GitHub's rate limits");
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "begun after the wake's earlier work, its budget met past its bound: owed still until twice its day",
    () =>
      Effect.gen(function* () {
        // Its first request already past the budget (a token's mint took the last), or one of
        // its own sent first: begun at 399 either way.
        for (const fails of ["pull 7", "threads 7"] as const)
          yield* Effect.gen(function* () {
            const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
            const gh = github({ errors: { [fails]: new GitHubBudgetExceeded(400) } });
            for (const now of [NOW, NOW + POST_OWED_MS - 1]) {
              yield* spentBy(399);
              expect(yield* (yield* posts(gh))(now), `${fails} ${now}`).toEqual([
                {
                  kind: "limited",
                  review: r.id,
                  by: "budget",
                  until: Option.none(),
                  onGitHub: false,
                },
              ]);
            }
            expect(
              (yield* activity).map((e) => e.kind),
              fails,
            ).not.toContain("review-post-given-up");
            // Twice its day: given up, the budget's line, whatever was spent before it.
            yield* spentBy(399);
            expect(yield* (yield* posts(gh))(NOW + POST_OWED_MS), fails).toEqual([
              { kind: "given up", review: r.id, why: BUDGET_HELD_POST, limited: Option.none() },
            ]);
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect(
    "GitHub's limit past its bound, begun after the wake's earlier work: given up as ever",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const gh = github({
          errors: {
            "threads 7": new GitHubRateLimited({ until: DateTime.makeUnsafe(NOW + 1) }),
          },
        });
        yield* spentBy(399);
        expect(yield* (yield* posts(gh))(NOW)).toEqual([
          { kind: "given up", review: r.id, why: LIMITS_HELD_POST, limited: Option.some(NOW + 1) },
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "two posts in one wake, the first sent whole, the second past its bound meeting the budget: the second owed still",
    () =>
      Effect.gen(function* () {
        const first = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS - 10 });
        // Tried before its bound, its last try at the bound: past it, still tried.
        yield* (yield* Store.ReviewStore).postTried(first.id, 1, NOW - 40);
        const second = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - POST_OWED_MS });
        const gh = github({ errors: { "threads 8": new GitHubBudgetExceeded(400) } });
        expect(yield* (yield* posts(gh))(NOW)).toEqual([
          { kind: "posted", review: first.id, skipped: [] },
          {
            kind: "limited",
            review: second.id,
            by: "budget",
            until: Option.none(),
            onGitHub: false,
          },
        ]);
        expect((yield* (yield* Store.ReviewStore).postsDue).map((p) => p.review)).toEqual([
          second.id,
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("GitHub's limit, then the budget at the bound: the line names the last try's", () =>
    Effect.gen(function* () {
      const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
      const errors: Record<string, unknown> = {
        "threads 7": new GitHubRateLimited({ until: DateTime.makeUnsafe(NOW) }),
      };
      const gh = github({ errors });
      expect((yield* (yield* posts(gh))(NOW - 1))[0]?.kind).toBe("limited");
      errors["threads 7"] = new GitHubBudgetExceeded(400);
      yield* spentBy(0);
      expect(yield* (yield* posts(gh))(NOW)).toEqual([
        { kind: "given up", review: r.id, why: BUDGET_HELD_POST, limited: Option.none() },
      ]);
      // And the other way: the budget, then GitHub's limit at the bound.
      const p = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - POST_OWED_MS });
      const other: Record<string, unknown> = { "threads 8": new GitHubBudgetExceeded(400) };
      const gh8 = github({ errors: other });
      expect((yield* (yield* posts(gh8))(NOW - 1))[0]?.kind).toBe("limited");
      other["threads 8"] = new GitHubRateLimited({ until: DateTime.makeUnsafe(NOW + 1) });
      yield* spentBy(0);
      expect(yield* (yield* posts(gh8))(NOW)).toEqual([
        { kind: "given up", review: p.id, why: LIMITS_HELD_POST, limited: Option.some(NOW + 1) },
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "its budget spent after its review was posted, before its bound: kept owed; the next wake goes on without posting it again",
    () =>
      Effect.gen(function* () {
        const ask = judged("f3", "Is this intended", { asked: true, sent_back: false });
        const r = yield* ended([ask], {
          status: "asks",
          asked: ["mona"],
          pr: 7 as PrNumber,
          said: NOW - 1,
        });
        const errors: Record<string, unknown> = { request: new GitHubBudgetExceeded(400) };
        const gh = github({ errors });
        const logs: Array<string> = [];
        const first = yield* postsOnly(yield* posts(gh), logs);
        expect(first.posts).toEqual([
          { kind: "limited", review: r.id, by: "budget", until: Option.none(), onGitHub: true },
        ]);
        expect(logs.filter((l) => l.includes("level=WARN"))).toEqual([]);
        expect(gh.calls.filter((c) => c.startsWith("review "))).toHaveLength(1);
        // The next wake, its budget whole: the review found posted, the rest sent, settled.
        delete errors.request;
        const at = gh.calls.length;
        expect(yield* (yield* posts(gh))(NOW + LIMIT_UNTOLD_MS)).toEqual([
          { kind: "posted", review: r.id, skipped: [] },
        ]);
        const later = gh.calls.slice(at);
        expect(later.filter((c) => c.startsWith("review "))).toEqual([]);
        expect(later.filter((c) => c.startsWith("request"))).toHaveLength(1);
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a limit met, then the store failing on its next read: the limit still told, the pass stopped, the wake at its time",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS + 1 });
        const second = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - 1 });
        const until = NOW + 60_000;
        const gh = github({
          errors: { "threads 7": new GitHubRateLimited({ until: DateTime.makeUnsafe(until) }) },
        });
        const real = yield* Store.ReviewStore;
        let reads = 0;
        const failing = {
          ...real,
          review: (id: number) =>
            reads++ === 0
              ? real.review(id)
              : Effect.fail(new Store.StoreError({ message: "the store is busy" })),
        };
        const logs: Array<string> = [];
        const out = yield* postsOnly(yield* posts(gh, 0, false, failing), logs);
        expect(out.posts).toEqual([
          {
            kind: "limited",
            review: r.id,
            by: "github",
            until: Option.some(until),
            onGitHub: false,
          },
        ]);
        expect(out.limited).toEqual(Option.some(until));
        expect(nextPass(out, Option.none(), NOW)).toEqual({ kind: "at", at: until });
        expect(gh.calls).toEqual(READ(7).slice(0, 2));
        expect((yield* real.postsDue).map((p) => p.review)).toEqual([r.id, second.id]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "owed its bound, held by limits, another writer settling it meanwhile: not owed, the limit told, nothing said",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const until = NOW + 60_000;
        const gh = github({
          errors: { "threads 7": new GitHubRateLimited({ until: DateTime.makeUnsafe(until) }) },
        });
        const real = yield* Store.ReviewStore;
        let reads = 0;
        // Settled by another writer between the try's read and its give-up.
        const racing = {
          ...real,
          review: (id: number) =>
            reads++ === 0
              ? real.review(id)
              : Effect.andThen(real.postDone(id, 1, NOW), real.review(id)),
        };
        const logs: Array<string> = [];
        const out = yield* postsOnly(yield* posts(gh, 0, false, racing), logs);
        expect(out.posts).toEqual([
          { kind: "not owed", review: r.id, limited: Option.some(until) },
        ]);
        expect(out.limited).toEqual(Option.some(until));
        expect(nextPass(out, Option.none(), NOW)).toEqual({ kind: "at", at: until });
        expect(logs.filter((l) => l.includes("level=WARN"))).toEqual([]);
        expect((yield* activity).map((e) => e.kind)).toEqual(["review-sent-back"]);
        expect(yield* real.postsDue).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("owed its bound: its last try posting it settles it posted, never not sent", () =>
    Effect.gen(function* () {
      const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
      const gh = github({});
      expect(yield* (yield* posts(gh))(NOW)).toEqual([
        { kind: "posted", review: r.id, skipped: [] },
      ]);
      expect(gh.calls).toEqual(sent(7, r.id));
      expect(yield* activity).toEqual([
        expect.objectContaining({ kind: "review-sent-back", key: endKey(r.id, 1) }),
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("owed its bound, superseded on its last try: settled superseded", () =>
    Effect.gen(function* () {
      const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
      const gh = github({ head: B });
      expect(yield* (yield* posts(gh))(NOW)).toEqual([{ kind: "superseded", review: r.id }]);
      expect(gh.calls).toEqual(["pull 7", `settle ${r.id} 1 review-post-superseded`]);
    }).pipe(Effect.provide(stores)),
  );

  /** The line a post given up at its bound says, its review known on GitHub or not. */
  const posted =
    "the review of `aaaaaaa` was posted; what followed it was not finished (24 hours passed)";
  const unfinished = "the post of the review of `aaaaaaa` was not finished (24 hours passed)";
  const givenUp = (r: { readonly id: number }, message: string) =>
    Effect.gen(function* () {
      expect((yield* activity).at(-1)).toEqual({
        kind: "review-post-given-up",
        message,
        key: postKey(r.id, 1),
      });
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
    });

  it.effect(
    "owed its bound, its last try posting the review and then failing to ask: given up, saying it was posted",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], {
          pr: 7 as PrNumber,
          said: NOW - POST_OWED_MS,
          asked: ["mona"],
        });
        const gh = github({ errors: { "request 7 mona": new GitHubFailed({ reason: "502" }) } });
        expect(yield* (yield* posts(gh))(NOW)).toEqual([
          { kind: "given up", review: r.id, why: "24 hours passed" },
        ]);
        expect(gh.calls).toEqual([
          ...READ(7),
          "review aaaaaaa REQUEST_CHANGES 1",
          `markThreaded ${r.id} f7`,
          "request 7 mona",
          `settle ${r.id} 1 review-post-given-up`,
        ]);
        yield* givenUp(r, posted);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "owed its bound, its last try posting the review and then failing to read the threads: given up, saying it was posted",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const gh = github({});
        const threads = gh.deps.threads;
        let reads = 0;
        gh.deps.threads = (pr) =>
          ++reads === 2
            ? Effect.suspend(() => {
                gh.calls.push("threads 7");
                return Effect.fail(new GitHubFailed({ reason: "502" }));
              })
            : threads(pr);
        expect(yield* (yield* posts(gh))(NOW)).toEqual([
          { kind: "given up", review: r.id, why: "24 hours passed" },
        ]);
        expect(gh.calls).toEqual([
          ...READ(7),
          "review aaaaaaa REQUEST_CHANGES 1",
          `markThreaded ${r.id} f7`,
          "threads 7",
          `settle ${r.id} 1 review-post-given-up`,
        ]);
        yield* givenUp(r, posted);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "owed its bound, its last try's settle failing in the store: failed, not given up; the next pass settles it posted",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const gh = github({});
        expect(yield* (yield* posts(gh, 1))(NOW)).toEqual([
          { kind: "failed", review: r.id, why: "the store is busy", next: NOW + MIN },
        ]);
        expect(gh.calls).toEqual([...sent(7, r.id), `tried ${r.id} 1`]);
        expect(yield* activity).toEqual([
          expect.objectContaining({ kind: "review-sent-back", key: endKey(r.id, 1) }),
        ]);
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([
          { review: r.id, end: 1, triedAt: NOW, begun: true },
        ]);
        gh.calls.length = 0;
        expect(yield* (yield* posts(gh))(NOW + MIN)).toEqual([
          { kind: "posted", review: r.id, skipped: [] },
        ]);
        expect(gh.calls).toEqual([
          ...READ(7),
          "threads 7",
          `markThreaded ${r.id} f7`,
          `settle ${r.id} 1`,
        ]);
        expect(gh.state.reviews).toHaveLength(1);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "owed its bound, posted by an earlier pass, its last try failing to ask: given up, saying it was posted",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], {
          pr: 7 as PrNumber,
          said: NOW - POST_OWED_MS,
          asked: ["mona"],
        });
        const gh = github({ errors: { "request 7 mona": new GitHubFailed({ reason: "502" }) } });
        gh.state.reviews.push(`said\n\n${REVIEW_MARKS[0]}\n${postMark(r.id, 1)}`);
        expect(yield* (yield* posts(gh))(NOW)).toEqual([
          { kind: "given up", review: r.id, why: "24 hours passed" },
        ]);
        expect(gh.calls).toEqual([
          ...READ(7),
          "request 7 mona",
          `settle ${r.id} 1 review-post-given-up`,
        ]);
        yield* givenUp(r, posted);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "owed its bound, posted earlier but where its comments went cannot be told: given up, claiming nothing posted",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const gh = github({});
        gh.state.reviews.push(`a review edited since\n${postMark(r.id, 1)}`);
        expect(yield* (yield* posts(gh))(NOW)).toEqual([
          { kind: "given up", review: r.id, why: "24 hours passed" },
        ]);
        expect(gh.calls).toEqual([...READ(7), `settle ${r.id} 1 review-post-given-up`]);
        yield* givenUp(r, unfinished);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "owed its bound, its give-up failing in the store: failed, its next try a minute on",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
        const gh = github({ errors: { "first file 7": new GitHubFailed({ reason: "502" }) } });
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        expect(yield* (yield* posts(gh, 1))(NOW).pipe(Effect.provide(logged))).toEqual([
          { kind: "failed", review: r.id, why: "502", next: NOW + MIN },
        ]);
        expect(gh.calls).toEqual([...READ(7), `settle ${r.id} 1 review-post-given-up`]);
        expect(logs.at(-1)).toContain("a review's post could not be given up: it stays owed");
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([
          { review: r.id, end: 1, begun: true },
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("left owed, its try not kept by the store: failed, due again on the next pass", () =>
    Effect.gen(function* () {
      const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 40 * MIN });
      const gh = github({ errors: { "first file 7": new GitHubFailed({ reason: "502" }) } });
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      expect(yield* (yield* posts(gh, 0, true))(NOW).pipe(Effect.provide(logged))).toEqual([
        { kind: "failed", review: r.id, why: "502", next: NOW + 40 * MIN },
      ]);
      expect(gh.calls).toEqual([...READ(7), `tried ${r.id} 1`]);
      expect(logs.at(-1)).toContain("a review's post's try could not be kept");
      // Not kept: the next pass tries it again at once.
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([
        { review: r.id, end: 1, begun: true },
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("one with no line of its end is said only on a pass that tries it", () =>
    Effect.gen(function* () {
      const r = yield* ended([of(7)], { pr: 7 as PrNumber });
      const gh = github({ errors: { "first file 7": new GitHubFailed({ reason: "502" }) } });
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const pass = yield* posts(gh);
      yield* pass(NOW).pipe(Effect.provide(logged));
      expect(logs.filter((l) => l.includes("no line of its end"))).toHaveLength(1);
      // Waiting a minute on: not said.
      expect(yield* pass(NOW + 30_000).pipe(Effect.provide(logged))).toEqual([
        { kind: "waiting", review: r.id, until: NOW + MIN },
      ]);
      expect(logs.filter((l) => l.includes("no line of its end"))).toHaveLength(1);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("given up only where its review still has that end, and as the store takes it", () =>
    Effect.gen(function* () {
      const r = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - POST_OWED_MS });
      const gh = github({});
      const s = yield* sender(gh);
      // Gone, of another end, or settled already: not owed, nothing said.
      expect(yield* s.abandon({ review: 99, end: 1 }, NOW, false)).toEqual({
        kind: "not owed",
        review: 99,
      });
      expect(yield* s.abandon({ review: r.id, end: 2 }, NOW, false)).toEqual({
        kind: "not owed",
        review: r.id,
      });
      expect(gh.calls).toEqual([]);
      expect(yield* (yield* Store.ReviewStore).postDone(r.id, 1, NOW)).toBe(true);
      expect(yield* s.abandon({ review: r.id, end: 1 }, NOW, false)).toEqual({
        kind: "not owed",
        review: r.id,
      });
      expect(gh.calls).toEqual([`settle ${r.id} 1 review-post-given-up`]);
      expect(yield* activity).toEqual([
        expect.objectContaining({ kind: "review-sent-back", key: endKey(r.id, 1) }),
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("the store failing while one is sent: said, its next try answered, the next sent", () =>
    Effect.gen(function* () {
      const a = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 20_000 });
      const b = yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - 10_000 });
      const gh = github({});
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      // The first settle, a's, fails in the store.
      const out = yield* (yield* posts(gh, 1))(NOW).pipe(Effect.provide(logged));
      expect(out).toEqual([
        { kind: "failed", review: a.id, why: "the store is busy", next: NOW + MIN },
        { kind: "posted", review: b.id, skipped: [] },
      ]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("a review's post could not be sent: it stays owed");
      expect(logs[0]).toContain(`review=${a.id}`);
      expect(logs[0]).toContain("end=1");
      expect(logs[0]).toContain('why="the store is busy"');
      expect(gh.calls).toEqual([...sent(7, a.id), `tried ${a.id} 1`, ...sent(8, b.id)]);
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([
        { review: a.id, end: 1, triedAt: NOW, begun: true },
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "a rate limit on one stops the rest, saying when it lifts; a spent budget, with no time",
    () =>
      Effect.gen(function* () {
        const a = yield* ended([of(7)], { pr: 7 as PrNumber, said: NOW - 30_000 });
        yield* ended([of(8)], { pr: 8 as PrNumber, said: NOW - 20_000 });
        const until = DateTime.makeUnsafe(NOW + 60_000);
        const limited = github({ errors: { "threads 7": new GitHubRateLimited({ until }) } });
        expect(yield* (yield* posts(limited))(NOW)).toEqual([
          {
            kind: "limited",
            review: a.id,
            by: "github",
            until: Option.some(NOW + 60_000),
            onGitHub: false,
          },
        ]);
        expect(limited.calls).toEqual(["pull 7", "threads 7"]);
        const spent = github({ errors: { "threads 7": new GitHubBudgetExceeded(5) } });
        expect(yield* (yield* posts(spent))(NOW)).toEqual([
          { kind: "limited", review: a.id, by: "budget", until: Option.none(), onGitHub: false },
        ]);
        expect(spent.calls).toEqual(["pull 7", "threads 7"]);
        expect((yield* (yield* Store.ReviewStore).postsDue).map((p) => p.triedAt)).toEqual([
          undefined,
          undefined,
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("the time owed is the end's line's: nothing but an end moves it", () =>
    Effect.gen(function* () {
      const r = yield* ended([fresh], { said: T0 + 5 });
      const store = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      // What else a review and its PR write meanwhile: its findings marked, its post tried and
      // settled with a line of its own, another line on the PR, the end's line recorded again.
      yield* store.markThreaded(r.id, ["f2"], T0 + 50);
      yield* store.postTried(r.id, 1, T0 + 55);
      yield* Store.postDoneSaying(store, repo)(r.id, 1, T0 + 60, {
        pr: PR,
        kind: "review-post-given-up",
        message: "m",
        key: postKey(r.id, 1),
      });
      yield* repo.record(PR, "enqueued", "x", T0 + 70);
      yield* repo.record(PR, "review-sent-back", "again", T0 + 80, endKey(r.id, 1));
      expect(yield* repo.recordedAt(endKey(r.id, 1))).toEqual(Option.some(T0 + 5));
      expect([endKey(r.id, 1), postKey(r.id, 1)]).toEqual([
        `review:${r.id}:end:1`,
        `review-post:${r.id}:end:1`,
      ]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a finding the review opened, its threads read lagging", () => {
  it.effect(
    "the read after sending failing, then the review found posted: marked all the same",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([fresh]);
        const gh = github({ lagging: true });
        const threads = gh.deps.threads;
        let reads = 0;
        gh.deps.threads = (pr) =>
          ++reads === 2
            ? Effect.suspend(() => {
                gh.calls.push("threads 7");
                return Effect.fail(new GitHubFailed({ reason: "502" }));
              })
            : threads(pr);
        const s = yield* sender(gh);
        expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("left owed");
        expect(gh.calls).toEqual([
          ...READS,
          "review aaaaaaa REQUEST_CHANGES 1",
          `markThreaded ${r.id} f2`,
          "threads 7",
        ]);
        gh.calls.length = 0;
        // The next pass: the review found by its mark, its thread still not shown; its comments
        // went on their lines, so the finding is marked again from that.
        expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 2)).kind).toBe("posted");
        expect(gh.calls).toEqual([
          ...READS,
          "threads 7",
          `markThreaded ${r.id} f2`,
          `settle ${r.id} 1`,
        ]);
        expect(gh.state.reviews).toHaveLength(1);
        expect(gh.state.threads).toHaveLength(1);
        const now = Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id));
        expect(now.findings.map((f) => [f.finding.id, f.threaded])).toEqual([["f2", true]]);
      }).pipe(Effect.provide(stores)),
  );
});

describe("a post replayed after GitHub took its review and the answer was lost", () => {
  /** Review `f2`'s post, cut as GitHub takes its review; then replayed. */
  const replay = (o: { went?: "lines" | "body"; lagging?: boolean }) =>
    Effect.gen(function* () {
      const r = yield* ended([fresh]);
      const gh = github({ went: o.went, lagging: o.lagging });
      const s = yield* sender(gh);
      gh.cut.at = 1;
      gh.cut.taken = true;
      expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("left owed");
      expect(gh.cut.changed).toBe(true);
      gh.cut.at = undefined;
      gh.calls.length = 0;
      const out = yield* s.sendPost({ review: r.id, end: 1 }, T0 + 2);
      const now = Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id));
      return { r, gh, out, threaded: now.findings.map((f) => f.threaded) };
    });

  it.effect(
    "its comments on their lines, its threads not yet shown: marked from where they went",
    () =>
      Effect.gen(function* () {
        const { r, gh, out, threaded } = yield* replay({ lagging: true });
        expect(out.kind).toBe("posted");
        expect(gh.calls).toEqual([
          ...READS,
          "threads 7",
          `markThreaded ${r.id} f2`,
          `settle ${r.id} 1`,
        ]);
        expect(gh.state.reviews).toHaveLength(1);
        expect(threaded).toEqual([true]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("its comments put in its body: nothing marked", () =>
    Effect.gen(function* () {
      const { r, gh, out, threaded } = yield* replay({ went: "body" });
      expect(out.kind).toBe("posted");
      expect(gh.state.reviews[0]).toContain(COMMENTS_IN_BODY);
      expect(gh.calls).toEqual([...READS, "threads 7", `settle ${r.id} 1`]);
      expect(threaded).toEqual([false]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("its threads shown: marked from the read, once", () =>
    Effect.gen(function* () {
      const { r, gh, out, threaded } = yield* replay({});
      expect(out.kind).toBe("posted");
      expect(gh.calls).toEqual([
        ...READS,
        "threads 7",
        `markThreaded ${r.id} f2`,
        `settle ${r.id} 1`,
      ]);
      expect(threaded).toEqual([true]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "found by one thread of its own while another lags: both its findings marked, settled",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([back, fresh]);
        const gh = github({});
        // The read shows the first thread the review opened, not yet the second.
        const threads = gh.deps.threads;
        gh.deps.threads = (pr) =>
          Effect.map(threads(pr), (ts) => ts.filter((t) => t.id !== "N102"));
        const s = yield* sender(gh);
        gh.cut.at = 1;
        gh.cut.taken = true;
        expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("left owed");
        expect(gh.state.threads.map((t) => t.id)).toEqual(["N101", "N102"]);
        gh.cut.at = undefined;
        gh.calls.length = 0;
        expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 2)).kind).toBe("posted");
        expect(gh.calls).toEqual([
          ...READS,
          "threads 7",
          `markThreaded ${r.id} f1,f2`,
          `settle ${r.id} 1`,
        ]);
        const now = Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id));
        expect(now.findings.map((f) => [f.finding.id, f.threaded])).toEqual([
          ["f1", true],
          ["f2", true],
        ]);
        expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("where its comments went cannot be told: owed still, nothing written", () =>
    Effect.gen(function* () {
      const r = yield* ended([fresh]);
      const gh = github({});
      gh.state.reviews.push(`a review edited since\n${postMark(r.id, 1)}`);
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "left owed",
        review: r.id,
        why: "where the posted review's comments went cannot be told",
        onGitHub: false,
      });
      expect(gh.calls).toEqual(READS);
      expect(yield* (yield* Store.ReviewStore).postsDue).toEqual([{ review: r.id, end: 1 }]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a pass with its ends due and its posts", () => {
  it.effect("concludes an end, then sends its post in the same pass, owed since the end", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      // An end a delivery handed on: the run reviewed, sending one finding back.
      const r = yield* store.startReview(PR, A, "main", Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(600_000, T0));
      const at = { review: r.id, kind: "review", attempt: c.claim } as const;
      yield* store.attemptAwaited(at, T0);
      const output = {
        summary: "one finding",
        findings: [
          Schema.decodeUnknownSync(Review.Finding)({
            id: "f2",
            kind: "other",
            title: "The lock is held twice",
            file: "src/a.rs",
            line: 3,
            confidence: 95,
            lean: "change",
            finding: "f",
            unsure: "u",
            checked: ["c"],
            would_clear: "w",
            suggestion: "s",
            evidence: { command: "cargo test", failed: true },
          }),
        ],
      };
      const kept = keptOf({ kind: "reviewed", output }, "main", null, []);
      expect(yield* store.attemptDelivered(at, A, kept, { kind: "conclude" }, T0 + 1)).toBe("due");
      const gh = github({});
      const c$ = conclusion({
        store,
        pull: (pr) =>
          Effect.sync(() => {
            gh.calls.push(`conclusion pull ${pr}`);
            return {
              head: A,
              fork: false,
              base: "main",
              trunk: "main",
              private: false,
              changedFiles: 1,
            };
          }),
        told: () =>
          Effect.succeed({
            requested: true,
            settings: defaultSettings(),
            bars: ReviewSettings.DEFAULT_SETTINGS,
          } as const),
        asked: () => Effect.succeed([]),
        concluded: (r, by, end, said, now) =>
          Store.concludeSaying(store, repo)(r.id, by, end, now, said),
      });
      const none = () => Effect.die("no review is taken");
      const w = worker({
        place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
        repo: "o/r",
        store,
        pull: none,
        told: none,
        filesChanged: none,
        headOf: none,
        threads: none,
        credential: none,
        start: none,
        failed: none,
      });
      const s = yield* sender(gh);
      const posts = sendDue(
        {
          postsDue: store.postsDue,
          owedSince: (due) => repo.recordedAt(endKey(due.review, due.end)),
          tried: (due, now) => store.postTried(due.review, due.end, now),
          begun: (due) => store.postBegun(due.review, due.end),
        },
        s,
      );
      const out = yield* pass(w, c$, posts)(T0 + 2);
      expect(out.due).toEqual([{ kind: "concluded", review: r.id, status: "changes" }]);
      expect(out.posts).toEqual([{ kind: "posted", review: r.id, skipped: [] }]);
      expect(out.limited).toBeUndefined();
      expect(gh.calls).toEqual([
        "conclusion pull 7",
        ...READS,
        "review aaaaaaa REQUEST_CHANGES 1",
        `markThreaded ${r.id} f2`,
        "threads 7",
        `markThreaded ${r.id} f2`,
        `settle ${r.id} 1`,
      ]);
      // Owed since its end, said under its key in the conclusion's own commit.
      expect(yield* repo.recordedAt(endKey(r.id, 1))).toEqual(Option.some(T0 + 2));
      expect(yield* store.postsDue).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a replay that finds its review posted marks what that review opened", () => {
  /**
   * f1's thread is deleted as it is replied in; the review opens f2's on its line; the read after
   * sending fails. Then a replay, its threads read as `shown` says.
   */
  const deleted = (shown: (ts: ReadonlyArray<CommentedThread>) => ReadonlyArray<CommentedThread>) =>
    Effect.gen(function* () {
      const r = yield* ended([back, fresh]);
      const gh = github({
        threads: [
          {
            id: "T1",
            resolved: false,
            commentId: 1,
            comments: [{ body: opener("The loop never ends"), ours: true }],
          },
        ],
      });
      const reply = gh.deps.reply;
      gh.deps.reply = (pr, commentId, body) =>
        commentId === 1
          ? Effect.suspend(() => {
              gh.calls.push("reply 1");
              gh.state.threads.splice(0, 1);
              return Effect.fail(new GitHubNotFound({ what: "comment 1" }));
            })
          : reply(pr, commentId, body);
      const threads = gh.deps.threads;
      let reads = 0;
      gh.deps.threads = (pr) =>
        ++reads === 2
          ? Effect.suspend(() => {
              gh.calls.push("threads 7");
              return Effect.fail(new GitHubFailed({ reason: "502" }));
            })
          : reads > 2
            ? Effect.map(threads(pr), shown)
            : threads(pr);
      const s = yield* sender(gh);
      expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("left owed");
      expect(gh.state.reviews[0]).toContain(`${openedMark([1])}\n${REVIEW_MARKS[0]}`);
      gh.calls.length = 0;
      const out = yield* s.sendPost({ review: r.id, end: 1 }, T0 + 2);
      const now = Option.getOrThrow(yield* (yield* Store.ReviewStore).review(r.id));
      return { r, gh, out, threaded: now.findings.map((f) => [f.finding.id, f.threaded]) };
    });

  it.effect(
    "found by a thread of its own: a finding whose thread was deleted meanwhile left unmarked",
    () =>
      Effect.gen(function* () {
        const { r, gh, out, threaded } = yield* deleted((ts) => ts);
        expect(out.kind).toBe("posted");
        expect(gh.calls).toEqual([
          ...READS,
          "threads 7",
          `markThreaded ${r.id} f2`,
          `settle ${r.id} 1`,
        ]);
        expect(threaded).toEqual([
          ["f1", false],
          ["f2", true],
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("found by its body alone, its threads not shown: as its body lists, and no more", () =>
    Effect.gen(function* () {
      const { r, gh, out, threaded } = yield* deleted(() => []);
      expect(out.kind).toBe("posted");
      expect(gh.calls).toEqual([
        ...READS,
        "threads 7",
        `markThreaded ${r.id} f2`,
        `settle ${r.id} 1`,
      ]);
      expect(threaded).toEqual([
        ["f1", false],
        ["f2", true],
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "seen by a thread of its own, its review not read yet: owed, known posted, nothing written",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([fresh]);
        const gh = github({
          threads: [
            {
              id: "N1",
              resolved: false,
              commentId: 101,
              comments: [{ body: `a finding\n${postMark(r.id, 1)}`, ours: true }],
            },
          ],
        });
        expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
          kind: "left owed",
          review: r.id,
          why: "the posted review cannot be read yet",
          onGitHub: true,
        });
        expect(gh.calls).toEqual(READS);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "posted before its body listed what it opened: marked as the plan would open them, as before",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([fresh]);
        const gh = github({});
        gh.state.reviews.push(`said\n\n${REVIEW_MARKS[0]}\n${postMark(r.id, 1)}`);
        expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
          "posted",
        );
        expect(gh.calls).toEqual([
          ...READS,
          "threads 7",
          `markThreaded ${r.id} f2`,
          `settle ${r.id} 1`,
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("its list naming a place outside its findings: cannot be told, nothing written", () =>
    Effect.gen(function* () {
      const r = yield* ended([fresh]);
      const gh = github({});
      gh.state.reviews.push(`said\n\n${openedMark([3])}\n${REVIEW_MARKS[0]}\n${postMark(r.id, 1)}`);
      expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
        kind: "left owed",
        review: r.id,
        why: "where the posted review's comments went cannot be told",
        onGitHub: false,
      });
      expect(gh.calls).toEqual(READS);
    }).pipe(Effect.provide(stores)),
  );
});

describe("what a post's line knows of its review", () => {
  it.effect(
    "the PR gone after its review was posted in the same try: says the review was posted",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([back, fresh]);
        const gh = github({
          threads: whole(),
          errors: { "reply 9": new GitHubNotFound({ what: "pull 7", pr: 7 }) },
        });
        expect(yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).toEqual({
          kind: "given up",
          review: r.id,
          why: "the PR is gone",
        });
        expect(gh.calls).toEqual([
          ...READS,
          ...SENT.slice(0, 4),
          "reply 9",
          `settle ${r.id} 1 review-post-given-up`,
        ]);
        expect((yield* activity).at(-1)).toEqual({
          kind: "review-post-given-up",
          message: `the review of \`${SHORT}\` was posted; what followed it was not finished (the PR is gone)`,
          key: postKey(r.id, 1),
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("the review refused, nothing known posted: claims nothing posted", () =>
    Effect.gen(function* () {
      const r = yield* ended([fresh]);
      const gh = github({ errors: { "review aaaaaaa": new GitHubRefused({ reason: "422" }) } });
      expect((yield* (yield* sender(gh)).sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe(
        "given up",
      );
      expect((yield* activity).at(-1)).toEqual({
        kind: "review-post-given-up",
        message: `the post of the review of \`${SHORT}\` was not finished (GitHub refused the review)`,
        key: postKey(r.id, 1),
      });
    }).pipe(Effect.provide(stores)),
  );
});

describe("a post in a pass, before its bound and at it", () => {
  const NOW = T0 + 2 * POST_OWED_MS;
  const of7 = judged("f7", "A finding on 7");
  const pass = (gh: ReturnType<typeof github>, store?: Store.ReviewStore["Service"]) =>
    Effect.gen(function* () {
      const real = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      return sendDue(
        {
          postsDue: real.postsDue,
          owedSince: (due) => repo.recordedAt(endKey(due.review, due.end)),
          tried: (due, now) => real.postTried(due.review, due.end, now),
          begun: (due) => real.postBegun(due.review, due.end),
        },
        yield* sender(gh, 0, store),
      );
    });

  it.effect(
    "left owed after its review was posted, before its bound: known posted, its next try",
    () =>
      Effect.gen(function* () {
        const r = yield* ended([of7], { said: NOW - 40 * POST_RETRY_MS, asked: ["mona"] });
        const gh = github({ errors: { "request 7 mona": new GitHubFailed({ reason: "502" }) } });
        expect(yield* (yield* pass(gh))(NOW)).toEqual([
          {
            kind: "left owed",
            review: r.id,
            why: "502",
            onGitHub: true,
            next: NOW + 40 * POST_RETRY_MS,
          },
        ]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("the store failing in its read at its bound: failed, not given up", () =>
    Effect.gen(function* () {
      const r = yield* ended([of7], { said: NOW - POST_OWED_MS });
      const real = yield* Store.ReviewStore;
      const gh = github({});
      const failing = {
        ...real,
        reviewAtHead: () => Effect.fail(new Store.StoreError({ message: "the store is busy" })),
      };
      expect(yield* (yield* pass(gh, failing))(NOW)).toEqual([
        { kind: "failed", review: r.id, why: "the store is busy", next: NOW + POST_RETRY_MS },
      ]);
      expect(gh.calls).toEqual(["pull 7"]);
      expect(yield* activity).toEqual([
        expect.objectContaining({ kind: "review-sent-back", key: endKey(r.id, 1) }),
      ]);
    }).pipe(Effect.provide(stores)),
  );
});
