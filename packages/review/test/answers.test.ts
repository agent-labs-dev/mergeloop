// An answer to a question: its delivery taken whole, and the reply it owes sent in its finding's
// thread, once, only while its review is the PR's latest at the PR's head.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review, ReviewSettings } from "@mergeloop/core";
import {
  type CommentedThread,
  GitHub,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
} from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { type AnswerSends, answerMark, postsThenAnswers, sendAnswers } from "../src/Answers.ts";
import { reviewDeliveriesOf } from "../src/Deliveries.ts";
import { reviewHold } from "../src/Gate.ts";
import { answerKey } from "../src/Keys.ts";
import { nextTry, POST_OWED_MS, POST_RETRY_MS } from "../src/Sending.ts";
import { answerSettle } from "../src/Wiring.ts";

const T0 = 1_800_000_000_000;
const PR = 7 as PrNumber;
const LEASE = 45 * 60_000;
const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const get = <A>(o: Option.Option<A>): A => Option.getOrThrow(o);
const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const bytes = (s: string) => new TextEncoder().encode(s).length;
const exec_ = (statement: string, ...params: ReadonlyArray<string | number>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement, params));

const judged = (id: string) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id,
    kind: "other",
    title: `Retry has no cap ${id}`,
    confidence: 90,
    lean: "change",
    finding: "f",
    sent_back: true,
    asked: false,
    threaded: true,
    bar: 50,
  });

/** PR 7's review of `head`, concluded sending `findings` back: its id. */
const concluded = (head: string, findings = [judged("f1")], at = T0) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    yield* store.startReview(PR, head, "main", Option.none(), Option.none(), at);
    const c = get(yield* store.claimReview(LEASE, at + 1));
    const done = {
      status: "changes" as const,
      error: Option.none(),
      refused: false,
      ranOut: Option.none(),
      summary: "s",
      findings,
      asked: [],
    };
    yield* store.concludeReview(
      c.id,
      { kind: "claim", claim: c.claim },
      { kind: "done", done, settles: [] },
      at + 2,
    );
    yield* store.postDone(c.id, 1, at + 3);
    return c.id;
  });

/** A question about `f1` of review `id`, claimed, its attempt awaited: its delivery's name. */
const asked = (id: number, at = T0 + 10) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const q = yield* store.addQuestion(id, "f1", "@merge-loop it is capped upstream", "ann", at);
    const [r] = get(yield* store.claimQuestion(LEASE, at + 1));
    const named = { pr: PR, review: id, question: q.id, attempt: r.claim };
    yield* store.attemptAwaited({ ...named, kind: "answer" }, at + 2);
    return named;
  });

/** The deliveries' consumer over the stores, what it armed counted. */
const consumer = (armed: { n: number }) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const repo = yield* Store.RepoStore;
    return reviewDeliveriesOf(store, repo.record, {
      also: Effect.sync(() => void armed.n++),
      inOne: (self) => repo.transaction(self),
    });
  });

const kinds = Effect.flatMap(Store.RepoStore, (repo) =>
  Effect.map(repo.events(Option.some(PR), 20), (es) => es.map((e) => `${e.kind}: ${e.message}`)),
);

/** GitHub as the replies read and write it: the PR, its threads, and what was asked of it. */
const github = (
  o: {
    head?: string;
    trunk?: string;
    told?: boolean;
    resolved?: boolean;
    reply?: () => Effect.Effect<void, unknown>;
    /** What reading the PR fails with, if it fails. */
    pullFails?: unknown;
    /** A fork: its real head is its pull ref's (`pullHead`), as `forkHead` answers it. */
    fork?: boolean;
    forkHead?: () => Effect.Effect<string, unknown>;
  } = {},
) => {
  const calls: Array<string> = [];
  const thread: CommentedThread = {
    id: "T1",
    resolved: o.resolved ?? false,
    commentId: 11,
    comments: [
      {
        body: `the finding\n\n${Review.FINDING_MARKS[0]}${Review.threadTitle("Retry has no cap f1")} -->`,
        ours: true,
      },
    ],
  };
  const state = { thread };
  const reads: AnswerSends["reads"] = {
    pull: () =>
      Effect.suspend(() => {
        calls.push("pull");
        if (o.pullFails !== undefined) return Effect.fail(o.pullFails);
        return Effect.succeed(undefined);
      }).pipe(
        Effect.map(() => ({
          head: o.head ?? "h1",
          fork: o.fork ?? false,
          base: "main",
          trunk: o.trunk ?? "main",
          private: false,
          changedFiles: 1,
          author: Option.none(),
        })),
      ),
    pullHead: () =>
      Effect.andThen(
        Effect.sync(() => calls.push("pull head")),
        o.forkHead?.() ?? Effect.succeed(o.head ?? "h1"),
      ),
    told: () =>
      Effect.sync(() => {
        calls.push("told");
        return (o.told ?? true) ? ({ requested: true } as never) : { requested: false };
      }),
    threads: () =>
      Effect.sync(() => {
        calls.push("threads");
        return [state.thread];
      }),
  };
  return {
    calls,
    state,
    reads,
    reply: (_: PrNumber, commentId: number, body: string) =>
      Effect.andThen(o.reply?.() ?? Effect.void, () =>
        Effect.sync(() => {
          calls.push(`reply ${commentId}`);
          state.thread = {
            ...state.thread,
            comments: [...state.thread.comments, { body, ours: true }],
          };
        }),
      ),
    resolve: (id: string, resolved: boolean) =>
      Effect.sync(() => {
        calls.push(`resolve ${id}`);
        state.thread = { ...state.thread, resolved };
      }),
  };
};

/** The replies owed, sent at `now` over `gh`, `settle` as the store's unless given. */
const sendAt = (gh: ReturnType<typeof github>, now: number, settle?: AnswerSends["settle"]) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const repo = yield* Store.RepoStore;
    const owed = yield* store.owedDue;
    return yield* sendAnswers({
      store,
      reads: gh.reads,
      reply: gh.reply,
      resolve: gh.resolve,
      settle: settle ?? answerSettle(store, repo),
    })(now, owed.replies);
  });

describe("an answer's delivery", () => {
  it.effect("is taken whole: the verdict read from the whole text, its line, its reply owed", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const armed = { n: 0 };
      const id = yield* concluded("h1");
      const named = yield* asked(id);
      // An answer past the store's cap, its verdict at its very end.
      const text = `${"é".repeat(Store.QUESTION_CAPS.answer)}\nVERDICT: withdrawn`;
      const d = yield* consumer(armed);
      expect(yield* d.answered(named, { kind: "answered", text })).toBe("concluded");
      expect(armed.n).toBe(1);
      expect(yield* kinds).toContain("review-withdrew: withdrew f1 on the author's reply");
      const r = get(yield* store.review(id));
      expect([r.status, r.findings[0]?.withdrawn]).toEqual(["approved", true]);
      expect(bytes(get(r.questions[0]?.answer ?? Option.none()))).toBeLessThanOrEqual(
        Store.QUESTION_CAPS.answer,
      );
      expect((yield* store.owedDue).replies).toMatchObject([{ review: id, withdrew: true }]);
      // Delivered again: nothing more.
      expect(yield* d.answered(named, { kind: "answered", text })).toBe("concluded");
      expect(armed.n).toBe(1);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("keeps why an answer failed, its reply owed", () =>
    Effect.gen(function* () {
      const store = Store.ReviewStore;
      const id = yield* concluded("h1");
      const named = yield* asked(id);
      const armed = { n: 0 };
      const d = yield* consumer(armed);
      const why = "the agent failed: out of turns";
      expect(yield* d.answered(named, { kind: "failed", why })).toBe("concluded");
      // Its reply owed: armed, nothing withdrawn, no line.
      expect(armed.n).toBe(1);
      expect(yield* kinds).not.toContain("review-withdrew: withdrew f1 on the author's reply");
      const q = get(yield* Effect.flatMap(store, (s) => s.review(id))).questions[0];
      expect([q?.error, q?.answer]).toEqual([Option.some(why), Option.none()]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("arms nothing and says nothing where it no longer acts; none awaited, nothing", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const armed = { n: 0 };
      const id = yield* concluded("h1");
      const named = yield* asked(id);
      const d = yield* consumer(armed);
      expect(
        yield* d.answered({ ...named, attempt: named.attempt + 5 }, { kind: "failed", why: "x" }),
      ).toBe("not awaited");
      yield* store.startReview(PR, "h2", "main", Option.none(), Option.none(), T0 + 15);
      const text = "VERDICT: withdrawn";
      expect(yield* d.answered(named, { kind: "answered", text })).toBe("concluded");
      expect(armed.n).toBe(0);
      expect(yield* kinds).not.toContain("review-withdrew: withdrew f1 on the author's reply");
      expect((yield* store.owedDue).replies).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  // An answer about an earlier head, whose finding the newer head's review sent back again in the
  // same thread: it is kept, and touches nothing of the newer review or the thread.
  it.effect("about an earlier head whose thread a newer review shares, acts on nothing", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const armed = { n: 0 };
      const one = yield* concluded("h1");
      const named = yield* asked(one);
      const two = yield* concluded("h2", [judged("f1")], T0 + 20);
      const d = yield* consumer(armed);
      const text = "It is capped upstream.\nVERDICT: withdrawn";
      expect(yield* d.answered(named, { kind: "answered", text })).toBe("concluded");
      expect(get(yield* store.review(one)).findings[0]?.sent_back).toBe(true);
      expect((yield* store.owedDue).replies).toEqual([]);
      const gh = github({ head: "h2" });
      expect(yield* sendAt(gh, T0 + 30)).toEqual([]);
      expect(gh.calls).toEqual([]);
      // The newer review still holds the PR: its thread is open.
      const hub = Layer.succeed(GitHub, {
        unresolvedThreads: () => Effect.succeed(1),
        diffId: () => Effect.succeed(Option.none()),
        commits: () => Effect.succeed(Option.none()),
      } as unknown as GitHub["Service"]);
      const decided = yield* reviewHold({
        repo: REPO,
        trunk: "main",
        review: { ...ReviewSettings.DEFAULT_SETTINGS, enabled: true },
        stacked: false,
        heads: [[PR, "h2", 1]],
        now: T0 + 40,
        step: { decide: () => true, record: () => {}, writeRows: () => {} },
      }).pipe(Effect.provide(hub));
      expect(decided.hold).toEqual(Option.some({ kind: "review_changes" }));
      expect(get(yield* store.review(two)).status).toBe("changes");
    }).pipe(Effect.provide(stores)),
  );
});

/** A review concluded at `h1`, its question answered `text` and its reply owed: the review's id. */
const owing = (text: string) =>
  Effect.gen(function* () {
    const id = yield* concluded("h1", [judged("f1"), judged("f2")]);
    const named = yield* asked(id);
    yield* TestClock.setTime(T0 + 20);
    yield* (yield* consumer({ n: 0 })).answered(named, { kind: "answered", text });
    return id;
  });

describe("an answer's reply", () => {
  for (const [label, text, withdrew] of [
    ["stands", "It is not capped.\nVERDICT: stands", false],
    ["withdrawn", "It is capped upstream.\nVERDICT: withdrawn", true],
  ] as const)
    it.effect(`is sent once, marked; the thread resolved only where it withdrew: ${label}`, () =>
      Effect.gen(function* () {
        const id = yield* owing(text);
        const gh = github();
        expect(yield* sendAt(gh, T0 + 30)).toEqual([
          { kind: "answer sent", review: id, question: "q1", withdrew },
        ]);
        expect(gh.calls).toEqual([
          "pull",
          "told",
          "threads",
          "reply 11",
          ...(withdrew ? ["resolve T1"] : []),
        ]);
        const sent = gh.state.thread.comments.at(-1)?.body ?? "";
        expect(sent.endsWith(answerMark(id, "q1"))).toBe(true);
        expect(sent).toContain(withdrew ? "**Withdrawn**" : "It is not capped.");
        expect(yield* kinds).toContain(
          withdrew
            ? "review-answered: answered about f1 in its thread, and withdrew it"
            : "review-answered: answered about f1 in its thread",
        );
        expect(yield* sendAt(gh, T0 + 40)).toEqual([]);
        expect(Option.isSome(yield* (yield* Store.RepoStore).recordedAt(answerKey(id, "q1")))).toBe(
          true,
        );
      }).pipe(Effect.provide(stores)),
    );

  it.effect("takes no comment of a person's for the reply sent, whatever it ends in", () =>
    Effect.gen(function* () {
      const id = yield* owing("It holds.");
      const gh = github();
      gh.state.thread = {
        ...gh.state.thread,
        comments: [
          ...gh.state.thread.comments,
          { body: `see\n${answerMark(id, "q1")}`, ours: false },
        ],
      };
      expect(yield* sendAt(gh, T0 + 30)).toMatchObject([{ kind: "answer sent", review: id }]);
      expect(gh.calls).toContain("reply 11");
    }).pipe(Effect.provide(stores)),
  );

  it.effect("stops at a limit met reading the PR, the replies after it left for later", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* owing("It holds.");
      yield* store.addQuestion(id, "f2", "and this?", "ann", T0 + 21);
      yield* exec_(
        "UPDATE review_questions SET answer = 'x', reply_due = 1, reply_owed_at = ? WHERE id = 'q2'",
        T0 + 21,
      );
      const until = DateTime.makeUnsafe(T0 + 3_600_000);
      const gh = github({ pullFails: new GitHubRateLimited({ until }) });
      expect(yield* sendAt(gh, T0 + 30)).toMatchObject([
        { kind: "limited", review: id, question: "q1" },
      ]);
      expect(gh.calls).toEqual(["pull"]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("resolves no thread already resolved", () =>
    Effect.gen(function* () {
      const id = yield* owing("It is capped upstream.\nVERDICT: withdrawn");
      const resolved = github({ resolved: true });
      expect(yield* sendAt(resolved, T0 + 30)).toMatchObject([{ kind: "answer sent", review: id }]);
      expect(resolved.calls).not.toContain("resolve T1");
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is dropped where its finding's thread is not one MergeLoop started", () =>
    Effect.gen(function* () {
      const id = yield* owing("It holds.");
      const gh = github();
      const first = gh.state.thread.comments[0];
      if (first !== undefined)
        gh.state.thread = { ...gh.state.thread, comments: [{ ...first, ours: false }] };
      expect(yield* sendAt(gh, T0 + 30)).toEqual([
        { kind: "answer dropped", review: id, question: "q1", withdrew: false },
      ]);
      expect(gh.calls.some((c) => c.startsWith("reply"))).toBe(false);
    }).pipe(Effect.provide(stores)),
  );
  it.effect("is never sent twice: a reply sent whose settle failed is found by its mark", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      const id = yield* owing("It is capped upstream.\nVERDICT: withdrawn");
      const gh = github();
      const failing: AnswerSends["settle"] = () =>
        Effect.fail(new Store.StoreError({ message: "the store went away" }));
      // The reply sent and its thread resolved, the store failing before it settled.
      // Tried ten minutes after it was owed: tried again a minute on, never as a post is.
      const at = T0 + 20 + 600_000;
      const first = yield* sendAt(gh, at, failing);
      expect(first).toMatchObject([
        { kind: "failed", review: id, question: "q1", next: at + POST_RETRY_MS },
      ]);
      // The thread opened again meanwhile: resolved again, the reply never sent twice.
      gh.state.thread = { ...gh.state.thread, resolved: false };
      expect(yield* sendAt(gh, at + 10, answerSettle(store, repo))).toEqual([
        { kind: "answer sent", review: id, question: "q1", withdrew: true },
      ]);
      expect(gh.calls.filter((c) => c.startsWith("reply"))).toEqual(["reply 11"]);
      expect(gh.calls.filter((c) => c.startsWith("resolve"))).toEqual(["resolve T1", "resolve T1"]);
    }).pipe(Effect.provide(stores)),
  );

  for (const [label, o, newer] of [
    ["a newer head's review is the PR's latest", {}, true],
    ["the PR's head moved", { head: "h9" }, false],
    ["the PR merges into another branch", { trunk: "release" }, false],
    ["the PR left the queue", { told: false }, false],
  ] as const)
    it.effect(`is dropped, no thread read or written, where ${label}`, () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const id = yield* owing("It is capped upstream.\nVERDICT: withdrawn");
        if (newer)
          yield* store.startReview(PR, "h2", "main", Option.none(), Option.none(), T0 + 25);
        const gh = github(o);
        expect(yield* sendAt(gh, T0 + 30)).toEqual([
          { kind: "answer dropped", review: id, question: "q1", withdrew: true },
        ]);
        expect(gh.calls.filter((c) => !["pull", "told"].includes(c))).toEqual([]);
        // A newer review's reply asks GitHub nothing: the store says so first.
        if (newer) expect(gh.calls).toEqual([]);
        expect(
          (yield* kinds).some((k) =>
            k.startsWith("review-answered: the answer about f1 was not posted"),
          ),
        ).toBe(true);
        expect((yield* store.owedDue).replies).toEqual([]);
      }).pipe(Effect.provide(stores)),
    );

  it.effect(
    "is given up past the post's bound from when it was owed, nothing asked of GitHub",
    () =>
      Effect.gen(function* () {
        const id = yield* owing("It holds.");
        const gh = github();
        const owedAt = (yield* (yield* Store.ReviewStore).owedDue).replies[0]?.owedAt ?? 0;
        expect(yield* sendAt(gh, owedAt + POST_OWED_MS + 1)).toEqual([
          { kind: "answer given up", review: id, question: "q1", withdrew: false },
        ]);
        expect(gh.calls).toEqual([]);
        expect((yield* kinds).some((k) => k.includes("owed past 24 hours"))).toBe(true);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "is left owed where GitHub fails, tried again as a post is; a limit stops the step",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const id = yield* owing("It holds.");
        const owedAt = (yield* store.owedDue).replies[0]?.owedAt ?? 0;
        const failed = github({ reply: () => Effect.fail(new GitHubFailed({ reason: "502" })) });
        const tried = owedAt + 600_000;
        expect(yield* sendAt(failed, tried)).toMatchObject([
          { kind: "left owed", review: id, question: "q1", next: nextTry(owedAt, tried) },
        ]);
        expect((yield* store.owedDue).replies[0]?.triedAt).toBe(tried);
        expect(yield* sendAt(github(), tried + 1)).toMatchObject([{ kind: "waiting", review: id }]);
        // A second reply owed: a limit on the first stops the step before it.
        yield* store.addQuestion(id, "f2", "and this?", "ann", tried);
        yield* exec_(
          "UPDATE review_questions SET answer = 'x', reply_due = 1, reply_owed_at = ? WHERE id = 'q2'",
          tried,
        );
        const until = DateTime.makeUnsafe(T0 + 3_600_000);
        const limited = github({ reply: () => Effect.fail(new GitHubRateLimited({ until })) });
        expect(yield* sendAt(limited, nextTry(owedAt, tried))).toMatchObject([
          { kind: "limited", review: id, until: Option.some(T0 + 3_600_000) },
        ]);
      }).pipe(Effect.provide(stores)),
  );
});

describe("the posts step", () => {
  it.effect(
    "reads what is owed once; the answers' replies after the posts, none past a limit",
    () =>
      Effect.gen(function* () {
        let reads = 0;
        const owed = Effect.sync(() => {
          reads++;
          return { posts: ["p"], replies: ["r"] };
        });
        const said: Array<string> = [];
        const step = (kind: string) =>
          postsThenAnswers(
            owed,
            (_, posts) =>
              Effect.sync(() => {
                said.push(`posts ${posts.join()}`);
                return [{ kind }];
              }),
            (_, replies) =>
              Effect.sync(() => {
                said.push(`replies ${replies.join()}`);
                return [{ kind: "sent" }];
              }),
          );
        expect(yield* step("posted")(T0)).toEqual([{ kind: "posted" }, { kind: "sent" }]);
        expect(yield* step("limited")(T0)).toEqual([{ kind: "limited" }]);
        expect([reads, said]).toEqual([2, ["posts p", "replies r", "posts p"]]);
      }),
  );
});

describe("an answer's reply, in each of its failures", () => {
  it.effect("sends no reply in a pass where any post's result carries a limit", () =>
    Effect.gen(function* () {
      const replies: Array<string> = [];
      const until = Option.some(T0 + 60_000);
      for (const held of [
        { kind: "given up", review: 1, why: "GitHub's rate limits held it", limited: until },
        { kind: "not owed", review: 1, limited: until },
        // The wake's own budget spent: a limit with no time it lifts.
        {
          kind: "given up",
          review: 1,
          why: "MergeLoop's own budget held it",
          limited: Option.none(),
        },
      ]) {
        const step = postsThenAnswers(
          Effect.succeed({ posts: [], replies: ["r"] }),
          () => Effect.succeed([held]),
          () =>
            Effect.sync(() => {
              replies.push("r");
              return [];
            }),
        );
        expect(yield* step(T0)).toEqual([held]);
      }
      expect(replies).toEqual([]);
    }),
  );

  it.effect("keeps one reply's store failure to that reply: the replies after it go on", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      const one = yield* owing("It holds.");
      yield* store.addQuestion(one, "f1", "and this?", "ann", T0 + 21);
      yield* exec_(
        "UPDATE review_questions SET answer = 'x', reply_due = 1, reply_owed_at = ? WHERE id = 'q2'",
        T0 + POST_OWED_MS,
      );
      const now = T0 + 20 + POST_OWED_MS + 1;
      const owed = (yield* store.owedDue).replies;
      let reads = 0;
      const gh = github();
      const out = yield* sendAnswers({
        // The first read of the review, the first reply's give-up, fails.
        store: {
          ...store,
          review: (id) =>
            reads++ === 0
              ? Effect.fail(new Store.StoreError({ message: "the store went away" }))
              : store.review(id),
        },
        reads: gh.reads,
        reply: gh.reply,
        resolve: gh.resolve,
        settle: answerSettle(store, repo),
      })(now, owed);
      expect(out).toMatchObject([
        {
          kind: "failed",
          review: one,
          question: "q1",
          why: expect.stringContaining("the store went away"),
          next: now + POST_RETRY_MS,
        },
        { kind: "answer sent", review: one, question: "q2" },
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("takes a store failure reading where it goes for no GitHub failure: nothing kept", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      yield* owing("It holds.");
      const now = T0 + 20 + 3_600_000;
      const owed = (yield* store.owedDue).replies;
      const gh = github();
      const out = yield* sendAnswers({
        store: {
          ...store,
          latestReview: () => Effect.fail(new Store.StoreError({ message: "the store went away" })),
        },
        reads: gh.reads,
        reply: gh.reply,
        resolve: gh.resolve,
        settle: answerSettle(store, repo),
      })(now, owed);
      expect(out).toMatchObject([
        {
          kind: "failed",
          why: expect.stringContaining("the store went away"),
          next: now + POST_RETRY_MS,
        },
      ]);
      expect(gh.calls).toEqual([]);
      expect((yield* store.owedDue).replies[0]?.triedAt).toBeUndefined();
    }).pipe(Effect.provide(stores)),
  );

  it.effect("keeps a try the store could not keep to that reply: the replies after it go on", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      const id = yield* owing("It holds.");
      yield* store.addQuestion(id, "f1", "and this?", "ann", T0 + 21);
      yield* exec_(
        "UPDATE review_questions SET answer = 'x', reply_due = 1, reply_owed_at = ? WHERE id = 'q2'",
        T0 + 21,
      );
      const now = T0 + 30;
      const owed = (yield* store.owedDue).replies;
      let replies = 0;
      const gh = github({
        // The first reply GitHub refuses for now; the second it takes.
        reply: () =>
          replies++ === 0 ? Effect.fail(new GitHubFailed({ reason: "502" })) : Effect.void,
      });
      const out = yield* sendAnswers({
        store: {
          ...store,
          questionReplyTried: () =>
            Effect.fail(new Store.StoreError({ message: "the store went away" })),
        },
        reads: gh.reads,
        reply: gh.reply,
        resolve: gh.resolve,
        settle: answerSettle(store, repo),
      })(now, owed);
      expect(out).toMatchObject([
        {
          kind: "failed",
          review: id,
          question: "q1",
          why: expect.stringContaining("the store went away"),
          next: now + POST_RETRY_MS,
        },
        { kind: "answer sent", review: id, question: "q2" },
      ]);
    }).pipe(Effect.provide(stores)),
  );

  for (const [label, head, sent] of [
    ["drops it, asking nothing more, where the PR's head is not the reviewed one", "h9", false],
    ["sends it where the PR's head is the reviewed one", "h1", true],
  ] as const)
    it.effect(`reads a fork's head from its PR where GitHub has no pull ref: ${label}`, () =>
      Effect.gen(function* () {
        const id = yield* owing("It holds.");
        const gh = github({
          fork: true,
          head,
          forkHead: () => Effect.fail(new GitHubNotFound({ what: "ref pull/7/head" })),
        });
        expect(yield* sendAt(gh, T0 + 30)).toMatchObject([
          { kind: sent ? "answer sent" : "answer dropped", review: id, question: "q1" },
        ]);
        if (sent) expect(gh.calls).toContain("reply 11");
        else expect(gh.calls).toEqual(["pull", "pull head"]);
      }).pipe(Effect.provide(stores)),
    );

  it.effect("reads a fork's head from its pull ref, and its PR's head where GitHub has none", () =>
    Effect.gen(function* () {
      const id = yield* owing("It holds.");
      // Its pull ref is the head under review, its PR's read lagging behind.
      const lagging = github({ fork: true, head: "h0", forkHead: () => Effect.succeed("h1") });
      expect(yield* sendAt(lagging, T0 + 30)).toMatchObject([{ kind: "answer sent", review: id }]);
      yield* exec_("UPDATE review_questions SET reply_due = 1");
      // GitHub has no pull ref, and the PR is out of the queue: dropped, not left owed.
      const gone = github({
        fork: true,
        told: false,
        forkHead: () => Effect.fail(new GitHubNotFound({ what: "ref pull/7/head" })),
      });
      expect(yield* sendAt(gone, T0 + 40)).toEqual([
        { kind: "answer dropped", review: id, question: "q1", withdrew: false },
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "takes a not-found naming the PR itself for GitHub's failure, never the PR's head",
    () =>
      Effect.gen(function* () {
        const id = yield* owing("It holds.");
        const gh = github({
          fork: true,
          forkHead: () => Effect.fail(new GitHubNotFound({ what: "pull 7", pr: 7 })),
        });
        expect(yield* sendAt(gh, T0 + 30)).toMatchObject([{ kind: "left owed", review: id }]);
        expect(gh.calls.some((c) => c.startsWith("reply"))).toBe(false);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("says why a failed answer has none, in the thread", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* concluded("h1");
      const named = yield* asked(id);
      yield* TestClock.setTime(T0 + 20);
      yield* (yield* consumer({ n: 0 })).answered(named, {
        kind: "failed",
        why: "the agent ran out of turns",
      });
      const gh = github();
      expect(yield* sendAt(gh, T0 + 30)).toMatchObject([{ kind: "answer sent", review: id }]);
      expect(gh.state.thread.comments.at(-1)?.body).toContain(
        "The agent could not answer: the agent ran out of turns",
      );
      expect((yield* store.owedDue).replies).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is still tried at its bound, given up only past it", () =>
    Effect.gen(function* () {
      const id = yield* owing("It holds.");
      const owedAt = (yield* (yield* Store.ReviewStore).owedDue).replies[0]?.owedAt ?? 0;
      expect(yield* sendAt(github(), owedAt + POST_OWED_MS)).toMatchObject([
        { kind: "answer sent", review: id },
      ]);
    }).pipe(Effect.provide(stores)),
  );
});
