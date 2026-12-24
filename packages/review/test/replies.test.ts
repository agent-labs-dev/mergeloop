// People's replies in the review's threads, as the review's pass takes them: the Rust's `heard`
// for a thread (`crates/web/src/pr_reply.rs`), over fakes of what the step reads and writes.
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review } from "@mergeloop/core";
import {
  AllowanceFloor,
  GitHubBudgetExceeded,
  GitHubFailed,
  GitHubFloored,
  GitHubNotFound,
  GitHubRateLimited,
  isLogin,
  RequestCount,
  type ReviewThread,
  STANDING_REVIEWS_READ,
} from "@mergeloop/github";
import {
  type KeptReply,
  paceOf,
  REPLIES_BACKOFF_MOST,
  REPLIES_HOLD_MOST_MS,
  type RepliesPace,
  type ReviewAnswers,
  type ReviewRecord,
} from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import { BACKOFF_FIRST_MS, paceAt, REPLY_WINDOW_MS } from "../src/Pace.ts";
import {
  mentions,
  plain,
  REPLY_REQUESTS_PER_PR,
  REPLY_REQUESTS_PER_WAKE,
  type RepliesDeps,
  type ReplyOutcome,
  replies,
  type Standing,
  TAKE_RESERVE_REQUESTS,
  threadAnswers,
} from "../src/Replies.ts";
import { nextPass, type PassAnswer } from "../src/Wake.ts";
import { RETRY_AFTER_MS, type Told } from "../src/Worker.ts";
import { finding } from "./support/world.ts";

const PR = 7 as PrNumber;
const HEAD_SHA = "b".repeat(40);
const NOW = 1_000_000;
const MENTION = "@mergeloop";

const judged = (id: string, o: { asked?: boolean; sentBack?: boolean; threaded?: boolean } = {}) =>
  ({
    finding: finding(id, `title ${id}`, "a.ts", 1, true),
    asked: o.asked ?? true,
    sent_back: o.sentBack ?? false,
    withdrawn: false,
    threaded: o.threaded ?? true,
    bar: "high",
    outcome: Option.none(),
  }) as unknown as Review.Judged;

const record = (findings: ReadonlyArray<Review.Judged>, status = "asks"): ReviewRecord =>
  ({
    id: 3,
    number: PR,
    status,
    findings,
    headSha: HEAD_SHA,
    trunk: Option.some("main"),
    answers: new Map(),
  }) as unknown as ReviewRecord;

const thread = (
  id: string,
  o: { resolvedBy?: string; reply?: { login: string; body: string } } = {},
): ReviewThread => ({
  id: `T_${id}`,
  resolved: o.resolvedBy !== undefined,
  resolvedBy: Option.fromNullishOr(o.resolvedBy),
  commentId: 1,
  body: `a finding\n\n${Review.FINDING_MARKS[0]}${Review.threadTitle(`title ${id}`)} -->`,
  reply: Option.fromNullishOr(o.reply),
});

const kept = (
  by: string,
  kind: KeptReply["fact"]["kind"] = "thread",
  pr = PR,
  o: { commit?: string; note?: string; heardAt?: number } = {},
): KeptReply =>
  ({
    fact: {
      kind,
      pr,
      by,
      ...(kind === "approved" || kind === "changes_requested"
        ? { commit: o.commit ?? HEAD_SHA }
        : {}),
      ...(kind === "changes_requested" ? { note: o.note ?? "" } : {}),
    },
    gen: 1,
    delivery: "d",
    heardAt: o.heardAt ?? 0,
  }) as KeptReply;

/** The step over a world: what it read and wrote, in order. */
const world = (o: {
  review?: ReviewRecord;
  replies?: ReadonlyArray<KeptReply>;
  threads?: ReadonlyArray<ReviewThread> | Error;
  writers?: ReadonlyArray<string>;
  author?: string;
  told?: boolean;
  answered?: boolean;
  prs?: ReadonlyArray<PrNumber>;
  failOn?: PrNumber;
  /** Whether the review was told how to answer already; whether the comment fails. */
  nudged?: boolean;
  commentFails?: Error;
  /** Whether each writer check counts a request on the wake's counter, as GitHub's client does. */
  counted?: boolean;
  /** Whether each PR's people are others than every other PR's. */
  perPr?: boolean;
  /** What the PR's own read fails with, if it fails. */
  pullFails?: Error;
  /** Whether the agent answers questions: off unless given. */
  agentAnswers?: boolean;
  /** What the store answers a question asked: kept unless given. */
  asked?: unknown;
  /** The branch the PR merges into now: `main` unless given. */
  trunk?: string;
  /** The reviews that stand on GitHub; unless given, each review of the PR kept, as kept. */
  standing?: ReadonlyArray<Standing>;
  /** When the review came to ask: none for never said; 0 unless given. */
  askedAt?: number | null;
  /** Each PR's replies, where they differ by PR. */
  repliesOf?: (pr: PrNumber) => ReadonlyArray<KeptReply>;
  /** The requests a PR's reads cost on the wake's counter: its read, whether told, its threads. */
  costs?: (pr: PrNumber) => {
    readonly pull: number;
    readonly told: number;
    readonly threads: number;
  };
  /** How many replies the drop of those kept too long drops. */
  expires?: number;
  /** The pace kept with the repo: shared by every step over it, as the store keeps it. */
  kept?: PaceKept;
  /** The PRs still replied on after a drop of those kept too long. */
  stillReplied?: ReadonlyArray<PrNumber>;
}) => {
  const box = o.kept ?? paceKept();
  /** `n` requests on the wake's counter, as GitHub's client counts them. */
  const spend = (n: number) =>
    Effect.forEach(
      Array.from({ length: n }),
      () =>
        RequestCount.use((c) => {
          if (c.limit !== undefined && c.count >= c.limit)
            return Effect.fail(new GitHubBudgetExceeded(c.limit));
          c.count += 1;
          return Effect.void;
        }),
      { discard: true },
    );
  const cost = (pr: PrNumber) => o.costs?.(pr) ?? { pull: 0, told: 0, threads: 0 };
  const seen: Array<string> = [];
  const comments: Array<string> = [];
  const expired: Array<number> = [];
  const fencedAt: Array<number> = [];
  let nudged = o.nudged ?? false;
  const answers: Array<ReviewAnswers> = [];
  const askedQuestions: Array<string> = [];
  const askedLimits: Array<unknown> = [];
  /** The time each question was asked at, and how many answers were settled before it. */
  const askedNow: Array<number> = [];
  const settledBefore: Array<number> = [];
  const cleared: Array<ReadonlyArray<KeptReply>> = [];
  const d: RepliesDeps = {
    agentAnswers: o.agentAnswers ?? false,
    replied: (limit, order) =>
      Effect.sync(() => {
        seen.push(`replied ${limit}`);
        const prs = (o.prs ?? [PR]).filter((p) => !order?.held.includes(p));
        const later = (p: PrNumber) => order?.overran.indexOf(p) ?? -1;
        return [...prs].sort((a, b) => later(a) - later(b)).slice(0, limit);
      }),
    stillReplied: (prs) =>
      Effect.succeed(prs.filter((p) => (o.stillReplied ?? o.prs ?? [PR]).includes(p))),
    pace: Effect.sync(() => {
      box.reads += 1;
      return box.value;
    }),
    setPace: (pace) =>
      Effect.sync(() => {
        box.writes += 1;
        box.value = pace;
      }),
    repo: "o/r",
    replies: (pr) =>
      Effect.suspend(() => {
        seen.push(`replies ${pr}`);
        return pr === o.failOn
          ? Effect.fail(new GitHubFailed({ reason: "down" }))
          : Effect.succeed(
              (o.repliesOf?.(pr) ?? o.replies ?? [kept("ann")]).map(
                (k) =>
                  ({
                    ...k,
                    fact: {
                      ...k.fact,
                      pr,
                      by: o.perPr === true ? `${k.fact.by}x${pr}` : k.fact.by,
                    },
                  }) as KeptReply,
              ),
            );
      }),
    clear: (taken) =>
      Effect.sync(() => {
        cleared.push(taken);
        return taken.length;
      }),
    expire: (now) =>
      Effect.sync(() => {
        expired.push(now);
        return o.expires ?? 0;
      }),
    store: {
      latestReview: () => Effect.succeed(Option.fromNullishOr(o.review)),
      answerReview: (_id: number, a: ReviewAnswers) =>
        Effect.sync(() => {
          answers.push(a);
          return o.answered ?? true;
        }),
      nudgeReview: (_id: number, at: number) =>
        Effect.sync(() => {
          seen.push("nudgeReview");
          fencedAt.push(at);
          if (nudged) return false;
          nudged = true;
          return true;
        }),
      releaseNudge: () =>
        Effect.sync(() => {
          seen.push("releaseNudge");
          nudged = false;
        }),
      askQuestion: (
        _id: number,
        finding: string,
        text: string,
        by: string,
        now: number,
        limits: unknown,
      ) =>
        Effect.sync(() => {
          seen.push("askQuestion");
          askedNow.push(now);
          settledBefore.push(answers.length);
          askedQuestions.push(`${finding} ${by}: ${text}`);
          askedLimits.push(limits);
          return o.asked ?? ({ kind: "asked", question: {} } as never);
        }),
    } as unknown as RepliesDeps["store"],
    pull: (pr) =>
      Effect.suspend(() => {
        seen.push(`pull ${pr}`);
        const paid = spend(cost(pr).pull);
        const standing =
          o.standing ??
          (o.replies ?? []).flatMap((k) =>
            k.fact.kind === "approved" || k.fact.kind === "changes_requested"
              ? [
                  {
                    login: k.fact.by,
                    state: k.fact.kind === "approved" ? "APPROVED" : "CHANGES_REQUESTED",
                    commit: Option.some(k.fact.commit),
                  },
                ]
              : [],
          );
        return o.pullFails !== undefined
          ? Effect.fail(o.pullFails)
          : Effect.as(paid, {
              now: { trunk: o.trunk ?? "main" } as never,
              author: Option.fromNullishOr(o.author ?? "ada"),
              standing,
            });
      }),
    told: (pr) =>
      Effect.andThen(
        spend(cost(pr).told),
        Effect.sync((): Told => {
          seen.push("told");
          return (o.told ?? true) ? ({ requested: true } as never) : { requested: false };
        }),
      ),
    threads: (pr) =>
      Effect.suspend(() => {
        seen.push(`threads ${pr}`);
        return o.threads instanceof Error
          ? Effect.fail(o.threads)
          : Effect.as(spend(cost(pr).threads), o.threads ?? []);
      }),
    canWrite: (login) =>
      Effect.andThen(
        o.counted === true
          ? RequestCount.use((c) => {
              if (c.limit !== undefined && c.count >= c.limit)
                return Effect.fail(new GitHubBudgetExceeded(c.limit));
              c.count += 1;
              return Effect.void;
            })
          : Effect.void,
        Effect.sync(() => {
          seen.push(`canWrite ${login}`);
          return (o.writers ?? ["ann", "bo"]).includes(login.toLowerCase());
        }),
      ),
    mention: Effect.succeed(MENTION),
    askedAt: () => Effect.succeed(o.askedAt === null ? Option.none() : Option.some(o.askedAt ?? 0)),
    comment: (_pr, body) =>
      Effect.suspend(() => {
        seen.push("comment");
        if (o.commentFails !== undefined) return Effect.fail(o.commentFails);
        comments.push(body);
        return Effect.void;
      }),
  };
  return {
    d,
    askedQuestions,
    askedLimits,
    askedNow,
    settledBefore,
    kept: box,
    seen,
    answers,
    cleared,
    comments,
    expired,
    fencedAt,
    nudged: () => nudged,
    run: replies(d)(NOW),
  };
};

/** The pace as the store keeps it, and how often it was read and written. */
interface PaceKept {
  value: RepliesPace | undefined;
  reads: number;
  writes: number;
}
const paceKept = (value?: RepliesPace): PaceKept => ({ value, reads: 0, writes: 0 });

const ONE_ASK = record([judged("f1")]);

describe("a thread of an asked finding, as GitHub has it now", () => {
  it.effect("resolved by someone who may write: fine as it is, the review approved by them", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, threads: [thread("f1", { resolvedBy: "bo" })] });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      expect(w.answers).toEqual([
        { answers: new Map([["f1", { call: "fine" }]]), by: "bo", note: "", status: "approved" },
      ]);
      expect(w.cleared.map((c) => c.length)).toEqual([1]);
      expect(w.seen).toEqual([
        "replied 10",
        "replies 7",
        "canWrite ann",
        "pull 7",
        "told",
        "threads 7",
        "canWrite bo",
      ]);
    }),
  );

  it.effect("replied in: the change asked for, its note trimmed and plain", () =>
    Effect.gen(function* () {
      const body = "  rename\u202e it\u0007\n\tplease  ";
      const w = world({
        review: ONE_ASK,
        threads: [thread("f1", { reply: { login: "bo", body } })],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
      expect(w.answers[0]?.answers.get("f1")).toEqual({
        call: "change",
        note: "rename it\n\tplease",
      });
      expect(w.answers[0]?.by).toBe("bo");
      // Trimmed after the stripping too.
      const marks = world({
        review: ONE_ASK,
        threads: [thread("f1", { reply: { login: "bo", body: "\u200e  rename it  \u200f" } })],
      });
      yield* marks.run;
      expect(marks.answers[0]?.answers.get("f1")).toEqual({ call: "change", note: "rename it" });
    }),
  );

  it.effect("with one ask still open, nothing is answered: the replies taken", () =>
    Effect.gen(function* () {
      const w = world({
        review: record([judged("f1"), judged("f2")]),
        threads: [thread("f1", { resolvedBy: "bo" }), thread("f2")],
      });
      expect(yield* w.run).toEqual([{ kind: "unanswered", pr: PR }]);
      expect([w.answers, w.cleared.length]).toEqual([[], 1]);
    }),
  );

  it.effect("every ask answered, by the last who answered; a change makes it changes", () =>
    Effect.gen(function* () {
      const w = world({
        review: record([judged("f1"), judged("f2")]),
        threads: [
          thread("f1", { resolvedBy: "bo" }),
          thread("f2", { reply: { login: "ann", body: "use the other API" } }),
        ],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
      expect(w.answers[0]?.by).toBe("ann");
      expect([...(w.answers[0]?.answers.keys() ?? [])]).toEqual(["f1", "f2"]);
    }),
  );

  it.effect("all fine, but something sent back still owed: changes", () =>
    Effect.gen(function* () {
      const w = world({
        review: record([judged("f1"), judged("s1", { asked: false, sentBack: true })]),
        threads: [thread("f1", { resolvedBy: "bo" }), thread("s1", { resolvedBy: "bo" })],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
      // The sent-back finding's thread is no answer: only an ask is answered.
      expect([...(w.answers[0]?.answers.keys() ?? [])]).toEqual(["f1"]);
    }),
  );

  it.effect("a reply that asks the App, or carries MergeLoop's reply mark, answers nothing", () =>
    Effect.gen(function* () {
      for (const body of [
        "@MergeLoop is this right?",
        "why, @mergeloop?",
        `done ${Review.REPLY_MARKS[0]}`,
        `done ${Review.REPLY_MARKS[1]}`,
      ]) {
        const w = world({
          review: ONE_ASK,
          threads: [thread("f1", { reply: { login: "bo", body } })],
        });
        expect(yield* w.run, body).toEqual([{ kind: "unanswered", pr: PR }]);
      }
    }),
  );

  it.effect("a reply of no one named, or resolved by no one named, answers nothing", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        threads: [thread("f1", { reply: { login: "", body: "fix" } })],
      });
      expect(yield* w.run).toEqual([{ kind: "unanswered", pr: PR }]);
      const gone = { ...thread("f1"), resolved: true, resolvedBy: Option.none() };
      const v = world({ review: ONE_ASK, threads: [gone] });
      expect(yield* v.run).toEqual([{ kind: "unanswered", pr: PR }]);
    }),
  );

  it.effect(
    "a reply in a thread of a finding sent back is no answer, nor a review that asks none",
    () =>
      Effect.gen(function* () {
        const w = world({
          review: record([judged("f1"), judged("s1", { asked: false, sentBack: true })]),
          threads: [
            thread("f1", { resolvedBy: "bo" }),
            thread("s1", { reply: { login: "bo", body: "that one is fine too" } }),
          ],
        });
        expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
        expect([...(w.answers[0]?.answers.keys() ?? [])]).toEqual(["f1"]);
        // Asking no one in a thread, as a review the agent could not make: never answered by one.
        const none = world({
          review: record([judged("s1", { asked: false, sentBack: true })]),
          threads: [thread("s1", { resolvedBy: "bo" })],
        });
        expect(yield* none.run).toEqual([{ kind: "unanswered", pr: PR }]);
        expect(none.answers).toEqual([]);
      }),
  );

  it("reads no answer from a thread resolved by no one named, or a reply of no one named", () => {
    const gone = { ...thread("f1"), resolved: true, resolvedBy: Option.none<string>() };
    expect(threadAnswers(ONE_ASK, [gone], MENTION)).toEqual([]);
    expect(
      threadAnswers(ONE_ASK, [thread("f1", { reply: { login: "", body: "fix" } })], MENTION),
    ).toEqual([]);
    expect(
      threadAnswers(ONE_ASK, [thread("f1", { reply: { login: "bo", body: "fix" } })], MENTION),
    ).toEqual([{ finding: "f1", answer: { call: "change", note: "fix" }, by: "bo" }]);
    // Trimmed before the cut too: leading spaces take none of its 4,000.
    const spaced = threadAnswers(
      ONE_ASK,
      [thread("f1", { reply: { login: "bo", body: `   ${"x".repeat(4_001)}` } })],
      MENTION,
    );
    expect(spaced.map((a) => (a.answer.call === "change" ? a.answer.note : ""))).toEqual([
      "x".repeat(4_000),
    ]);
    // A long reply: its note cut to 4,000 characters.
    const long = threadAnswers(
      ONE_ASK,
      [thread("f1", { reply: { login: "bo", body: "x".repeat(4_001) } })],
      MENTION,
    );
    expect(long.map((a) => (a.answer.call === "change" ? a.answer.note.length : 0))).toEqual([
      4_000,
    ]);
  });

  it.effect("a resolved thread with a reply in it is a resolve: fine as it is", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        threads: [thread("f1", { resolvedBy: "bo", reply: { login: "ann", body: "fix it" } })],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      expect(w.answers[0]?.answers.get("f1")).toEqual({ call: "fine" });
    }),
  );

  it.effect("a finding its post has not marked threaded is answered by no thread", () =>
    Effect.gen(function* () {
      // Concluded, not yet posted, or folded into the review's body: a thread of its title, an
      // earlier review's, answers nothing.
      const unposted = record([judged("f1", { threaded: false })]);
      const w = world({ review: unposted, threads: [thread("f1", { resolvedBy: "bo" })] });
      expect(yield* w.run).toEqual([{ kind: "unanswered", pr: PR }]);
      const replied = [thread("f1", { reply: { login: "bo", body: "x" } })];
      expect(threadAnswers(unposted, replied, MENTION)).toEqual([]);
      // Marked threaded once posted: answered.
      const v = world({ review: ONE_ASK, threads: [thread("f1", { resolvedBy: "bo" })] });
      expect(yield* v.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
    }),
  );

  it.effect("a thread of no finding the review keeps answers nothing", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, threads: [thread("other", { resolvedBy: "bo" })] });
      expect(yield* w.run).toEqual([{ kind: "unanswered", pr: PR }]);
    }),
  );
});

describe("who answers", () => {
  it.effect("the PR's author: a change they ask of themselves is no answer, a resolve is", () =>
    Effect.gen(function* () {
      const asked = world({
        review: ONE_ASK,
        author: "Bo",
        threads: [thread("f1", { reply: { login: "bo", body: "I'll fix it" } })],
      });
      expect(yield* asked.run).toEqual([{ kind: "unanswered", pr: PR }]);
      const resolved = world({
        review: ONE_ASK,
        author: "bo",
        threads: [thread("f1", { resolvedBy: "bo" })],
      });
      expect(yield* resolved.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
    }),
  );

  it.effect("someone who may not write: nothing, and no thread read", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("cy")],
        threads: [thread("f1", { resolvedBy: "cy" })],
      });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "by no one who may write" }]);
      expect(w.seen).toEqual(["replied 10", "replies 7", "canWrite cy"]);
      expect(w.cleared.length).toBe(1);
    }),
  );

  it.effect("a stranger's reply first, then a writer's: their threads read", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("cy"), kept("bo")],
        threads: [thread("f1", { resolvedBy: "bo" })],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      expect(w.seen.filter((s) => s.startsWith("canWrite"))).toEqual([
        "canWrite cy",
        "canWrite bo",
      ]);
    }),
  );

  it.effect("an answer in the thread by someone who may not write is not taken", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, threads: [thread("f1", { resolvedBy: "cy" })] });
      expect(yield* w.run).toEqual([{ kind: "unanswered", pr: PR }]);
    }),
  );

  it.effect("GitHub is asked once per login in a wake, in any case", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("Ann"), kept("ann")],
        threads: [thread("f1", { resolvedBy: "ANN" })],
        prs: [PR, 8 as PrNumber],
      });
      yield* w.run;
      expect(w.seen.filter((s) => s.startsWith("canWrite"))).toEqual(["canWrite Ann"]);
    }),
  );

  it.effect("a login with an underscore is a login: asked, and may answer", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("ann_corp")],
        writers: ["ann_corp"],
        threads: [thread("f1", { resolvedBy: "ann_corp" })],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      expect(w.answers[0]?.by).toBe("ann_corp");
    }),
  );

  it.effect("a writer found first: the replies after them are not checked", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("bo"), kept("cy")],
        threads: [thread("f1", { resolvedBy: "bo" })],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      expect(w.seen.filter((s) => s.startsWith("canWrite"))).toEqual(["canWrite bo"]);
    }),
  );

  it.effect("a login GitHub does not make is no one who may write, never asked", () =>
    Effect.gen(function* () {
      expect(isLogin("ann\u202e")).toBe(false);
      const w = world({ review: ONE_ASK, replies: [kept("ann\u202e")], writers: ["ann\u202e"] });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "by no one who may write" }]);
      expect(w.seen.some((s) => s.startsWith("canWrite"))).toBe(false);
    }),
  );
});

describe("what is taken and dropped", () => {
  it.effect("no review, or one that asks no one, is dropped with nothing read of GitHub", () =>
    Effect.gen(function* () {
      for (const [review, why] of [
        [undefined, "no review"],
        [record([judged("f1")], "approved"), "asks no one"],
        [record([judged("f1")], "changes"), "asks no one"],
        [record([judged("f1")], "failed"), "asks no one"],
      ] as const) {
        const w = world({ ...(review === undefined ? {} : { review }) });
        expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why }]);
        expect(w.seen).toEqual(["replied 10", "replies 7"]);
        expect(w.cleared.length).toBe(1);
      }
    }),
  );

  it.effect("a PR not told to merge is dropped before its threads are read", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, told: false });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "not told to merge" }]);
      expect(w.seen.includes("threads 7")).toBe(false);
    }),
  );

  it.effect("a review answered already is dropped, its replies taken", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        threads: [thread("f1", { resolvedBy: "bo" })],
        answered: false,
      });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "answered already" }]);
      expect(w.cleared.length).toBe(1);
    }),
  );

  it.effect("a limit stops the step there, keeping the PR's replies and the PRs after it", () =>
    Effect.gen(function* () {
      const until = DateTime.makeUnsafe(NOW + 5_000);
      const w = world({
        review: ONE_ASK,
        threads: new GitHubRateLimited({ until }),
        prs: [PR, 8 as PrNumber],
      });
      expect(yield* w.run).toEqual([{ kind: "limited", pr: PR, until: Option.some(NOW + 5_000) }]);
      expect([w.cleared, w.seen.includes("replies 8")]).toEqual([[], false]);
    }),
  );

  it.effect("a PR GitHub has none of: its replies dropped, not tried again", () =>
    Effect.gen(function* () {
      const gone = world({
        review: ONE_ASK,
        threads: new GitHubNotFound({ what: "no PR #7 in o/r", pr: 7 }),
      });
      expect(yield* gone.run).toEqual([{ kind: "dropped", pr: PR, why: "no such PR" }]);
      expect(gone.cleared.length).toBe(1);
      // The PR's own read saying so: dropped too.
      const unread = world({
        review: ONE_ASK,
        pullFails: new GitHubNotFound({ what: "no PR #7 in o/r", pr: 7 }),
      });
      expect(yield* unread.run).toEqual([{ kind: "dropped", pr: PR, why: "no such PR" }]);
      expect(unread.cleared.length).toBe(1);
      expect(unread.seen.includes("threads 7")).toBe(false);
      // Another PR's, or no PR named: a failure, kept.
      for (const e of [
        new GitHubNotFound({ what: "no PR #8 in o/r", pr: 8 }),
        new GitHubNotFound({ what: "repo o/r" }),
      ]) {
        const w = world({ review: ONE_ASK, threads: e });
        expect(yield* w.run).toEqual([{ kind: "failed", pr: PR, next: NOW + RETRY_AFTER_MS }]);
        expect(w.cleared).toEqual([]);
      }
    }),
  );

  it.effect("any other failure keeps that PR's replies, for a pass a minute on, and goes on", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, prs: [PR, 8 as PrNumber], failOn: PR, threads: [] });
      expect(yield* w.run).toEqual([
        { kind: "failed", pr: PR, next: NOW + RETRY_AFTER_MS },
        { kind: "unanswered", pr: 8 },
      ]);
      expect(w.cleared.length).toBe(1);
    }),
  );
});

describe("what a person wrote, kept plain", () => {
  it("strips control and bidirectional characters but tabs and new lines, cut to its most", () => {
    expect(
      plain(
        "a\u0000b\u001bc\u007fd\u0085e\u061cf\u200eg\u200fh\u202ai\u202ej\u2066k\u2069l\r\n\tm",
        100,
      ),
    ).toBe("abcdefghijkl\n\tm");
    // Each upper edge stripped; the cut after the stripping.
    expect(plain("a\u001fb\u009fc", 10)).toBe("abc");
    expect(plain("\u0000aaaa", 4)).toBe("aaaa");
    expect(plain("\u202ea\u2069b\u202ec", 2)).toBe("ab");
    expect([...plain("é".repeat(4_005), 4_000)].length).toBe(4_000);
    expect(plain("😀".repeat(3), 2)).toBe("😀😀");
  });

  it("tells a mention of the App as GitHub would: whole, in any case", () => {
    expect(mentions("ask @MERGELOOP here", MENTION)).toBe(true);
    expect(mentions("@mergeloop", MENTION)).toBe(true);
    expect(mentions("(@mergeloop)", MENTION)).toBe(true);
    expect(mentions("@mergeloop-bot", MENTION)).toBe(false);
    expect(mentions("@mergeloop_x", MENTION)).toBe(false);
    expect(mentions("x@mergeloop", MENTION)).toBe(false);
    expect(mentions("@mergeloopé", MENTION)).toBe(false);
    expect(mentions("@mergeloop2", MENTION)).toBe(false);
    expect(mentions("x@mergeloop and @mergeloop", MENTION)).toBe(true);
    expect(mentions("nothing here", MENTION)).toBe(false);
  });

  it("reads the one code point on each side of a mention, a pair of surrogates as one", () => {
    // A letter past the first plane is a letter on either side.
    expect(mentions("\u{1D400}@mergeloop", MENTION)).toBe(false);
    expect(mentions("@mergeloop\u{1D400}", MENTION)).toBe(false);
    // An emoji is no letter, and a surrogate alone is none either, on either side.
    expect(mentions("😀@mergeloop😀", MENTION)).toBe(true);
    for (const lone of ["\uD835", "\uDC00"]) {
      expect(mentions(`${lone}@mergeloop`, MENTION)).toBe(true);
      expect(mentions(`@mergeloop${lone}`, MENTION)).toBe(true);
      expect(mentions(`a${lone}@mergeloop`, MENTION)).toBe(true);
    }
    // The first code point past the first plane is read whole on either side; the last of the
    // first plane is read alone.
    expect(mentions("\u{10000}@mergeloop", MENTION)).toBe(false);
    expect(mentions("@mergeloop\u{10000}", MENTION)).toBe(false);
    expect(mentions("a\uFFFF@mergeloop", MENTION)).toBe(true);
    expect(mentions("@mergeloop\uFFFFa", MENTION)).toBe(true);
    // A mention right after another word's letter, then a whole one, in a long reply.
    expect(mentions(`${"x@mergeloop".repeat(10_000)} @mergeloop`, MENTION)).toBe(true);
  });
});

const FAILED = record([], "failed");
const approval = (by: string, commit = HEAD_SHA) => kept(by, "approved", PR, { commit });
const changes = (by: string, note: string, commit = HEAD_SHA) =>
  kept(by, "changes_requested", PR, { commit, note });

// A review is of the PR on the branch it merges into: on another branch, a person's word answers
// nothing of the review made for the first, and the PR is not told how to answer it.
describe("a review made for another branch than the PR merges into now", () => {
  for (const [label, o] of [
    ["an approval", { replies: [approval("bo")] }],
    [
      "a thread resolved",
      { replies: [kept("ann")], threads: [thread("f1", { resolvedBy: "bo" })] },
    ],
    ["something said", { replies: [kept("bo", "said")] }],
  ] as const)
    it.effect(`answers nothing, tells nothing: ${label}`, () =>
      Effect.gen(function* () {
        const w = world({ review: ONE_ASK, trunk: "release", ...o });
        expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "for another branch" }]);
        expect(w.answers).toEqual([]);
        expect(w.comments).toEqual([]);
        expect(w.seen).not.toContain("told");
        expect(w.cleared.length).toBe(1);
      }),
    );

  it.effect("one from before the branch was kept is answered on any", () =>
    Effect.gen(function* () {
      const w = world({
        review: { ...ONE_ASK, trunk: Option.none() },
        trunk: "release",
        replies: [approval("bo")],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
    }),
  );
});

describe("a review of the PR by someone who may write, at the head the agent reviewed", () => {
  it.effect("an approval answers every ask as fine: approved, by them", () =>
    Effect.gen(function* () {
      const w = world({ review: record([judged("f1"), judged("f2")]), replies: [approval("bo")] });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      expect(w.answers).toEqual([
        {
          answers: new Map([
            ["f1", { call: "fine" }],
            ["f2", { call: "fine" }],
          ]),
          by: "bo",
          note: "",
          status: "approved",
        },
      ]);
      // Nothing of the threads read: the review of the PR answered it.
      expect(w.seen.some((s) => s.startsWith("threads"))).toBe(false);
      expect(w.cleared.length).toBe(1);
    }),
  );

  it.effect("an approval releases a review that failed, which asks nothing", () =>
    Effect.gen(function* () {
      const w = world({ review: FAILED, replies: [approval("bo")] });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      expect(w.answers[0]).toEqual({ answers: new Map(), by: "bo", note: "", status: "approved" });
      // Something sent back still owed: changes.
      const owed = world({
        review: record([judged("s1", { asked: false, sentBack: true })], "failed"),
        replies: [approval("bo")],
      });
      expect(yield* owed.run).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
    }),
  );

  it.effect("a request for changes sends every ask back, its body the note: changes, always", () =>
    Effect.gen(function* () {
      const w = world({
        review: record([judged("f1")]),
        replies: [changes("bo", "  use\u202e the other\u0007 API  ")],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
      expect(w.answers[0]).toEqual({
        answers: new Map([["f1", { call: "change", note: "use the other API" }]]),
        by: "bo",
        note: "use the other API",
        status: "changes",
      });
      // Of a review that asks nothing, as one that failed: changes too, its note said.
      const none = world({ review: FAILED, replies: [changes("bo", "\u200e ")] });
      expect(yield* none.run).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
      expect(none.answers[0]).toEqual({
        answers: new Map(),
        by: "bo",
        note: "Asked for changes on GitHub.",
        status: "changes",
      });
      // Its note cut as a thread's is.
      const long = world({ review: ONE_ASK, replies: [changes("bo", "x".repeat(4_001))] });
      yield* long.run;
      expect(long.answers[0]?.note.length).toBe(4_000);
    }),
  );

  it.effect("the first that answers wins; a reply before it that missed is not told", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("cy", "said"), approval("bo"), changes("ann", "no")],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      expect([w.answers.length, w.comments]).toEqual([1, []]);
      expect(w.cleared[0]?.length).toBe(3);
    }),
  );

  it.effect("not told to merge: nothing answered", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, replies: [approval("bo")], told: false });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "not told to merge" }]);
      expect(w.answers).toEqual([]);
    }),
  );

  it.effect("a review that waits on no human: nothing, nothing read", () =>
    Effect.gen(function* () {
      for (const status of ["approved", "changes", "pending", "running", "stale"]) {
        const w = world({ review: record([judged("f1")], status), replies: [approval("bo")] });
        expect(yield* w.run, status).toEqual([{ kind: "dropped", pr: PR, why: "asks no one" }]);
        expect(w.seen).toEqual(["replied 10", "replies 7"]);
      }
    }),
  );
});

describe("a reply that does not answer the review: the PR told how, once for the review", () => {
  it.effect("a review of another commit: told the commit the agent reviewed", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, replies: [approval("bo", "c".repeat(40))] });
      expect(yield* w.run).toEqual([{ kind: "nudged", pr: PR }]);
      expect(w.answers).toEqual([]);
      expect(w.comments).toEqual([
        `@bo, MergeLoop's review still holds this PR: it asks a human about 1 thing. Your review is of \`ccccccc\`, but the agent reviewed \`bbbbbbb\`, so it doesn't answer it. Answer each ask in its thread: resolve it if it's fine as it is, or reply with the change it needs. Approving the PR answers them all as fine, and requesting changes sends them all to the author. The PR keeps its place in the queue meanwhile.`,
      ]);
      // A commit that is not one is never shown.
      const odd = world({ review: ONE_ASK, replies: [approval("bo", "`<b>x</b>")] });
      yield* odd.run;
      expect(odd.comments[0]).toContain("Your review is of another commit, but the agent reviewed");
      expect(odd.comments[0]).not.toContain("<b>");
    }),
  );

  it.effect("by someone who may not write: told only a writer may; the commit read first", () =>
    Effect.gen(function* () {
      const w = world({ review: FAILED, replies: [approval("cy")] });
      expect(yield* w.run).toEqual([{ kind: "nudged", pr: PR }]);
      expect(w.comments).toEqual([
        "@cy, MergeLoop's review still holds this PR: the agent's review failed, so it waits for a human's review. Your review doesn't answer it: only someone who can push to the repo may. Ask someone who can. The PR keeps its place in the queue meanwhile.",
      ]);
      // Of another commit too: that is what it is told, and who may write is not asked.
      const v = world({ review: FAILED, replies: [approval("cy", "c".repeat(40))] });
      yield* v.run;
      expect(v.comments[0]).toContain("Your review is of `ccccccc`");
      expect(v.seen.some((s) => s.startsWith("canWrite"))).toBe(false);
    }),
  );

  it.effect("something said: comments do not answer it, and how to", () =>
    Effect.gen(function* () {
      const w = world({
        review: record([judged("f1"), judged("f2")]),
        replies: [kept("cy", "said")],
      });
      expect(yield* w.run).toEqual([{ kind: "nudged", pr: PR }]);
      expect(w.comments[0]).toContain(
        "it asks a human about 2 things. Comments here don't answer it. Answer each ask",
      );
      // Told: the fence stays, so the review is told once.
      expect(w.nudged()).toBe(true);
      const failed = world({ review: FAILED, replies: [kept("cy", "said")] });
      yield* failed.run;
      expect(failed.comments[0]).toContain(
        "Comments here don't answer it. Approve the PR, or request changes.",
      );
    }),
  );

  it.effect("told once for the review: a review told already is not told again", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, replies: [kept("cy", "said")], nudged: true });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "told already" }]);
      expect([w.comments, w.seen.includes("told")]).toEqual([[], false]);
    }),
  );

  it.effect("not told to merge, or a login GitHub does not make: not told, the fence let go", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, replies: [kept("cy", "said")], told: false });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "not told to merge" }]);
      expect([w.comments, w.nudged()]).toEqual([[], false]);
      const odd = world({ review: ONE_ASK, replies: [kept("c y", "said")] });
      expect(yield* odd.run).toEqual([{ kind: "dropped", pr: PR, why: "by no one named" }]);
      expect(odd.seen.includes("nudgeReview")).toBe(false);
    }),
  );

  it.effect("a comment that fails lets the fence go and keeps the replies, to try again", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("cy", "said")],
        commentFails: new GitHubFailed({ reason: "down" }),
      });
      expect(yield* w.run).toEqual([{ kind: "failed", pr: PR, next: NOW + RETRY_AFTER_MS }]);
      expect([w.cleared, w.nudged()]).toEqual([[], false]);
      const until = DateTime.makeUnsafe(NOW + 5_000);
      const limited = world({
        review: ONE_ASK,
        replies: [kept("cy", "said")],
        commentFails: new GitHubRateLimited({ until }),
      });
      expect(yield* limited.run).toEqual([
        { kind: "limited", pr: PR, until: Option.some(NOW + 5_000) },
      ]);
      expect([limited.cleared, limited.nudged()]).toEqual([[], false]);
    }),
  );

  it.effect("the earliest reply that missed is the one told", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("cy", "said"), approval("bo", "c".repeat(40))],
      });
      expect(yield* w.run).toEqual([{ kind: "nudged", pr: PR }]);
      expect(w.comments).toHaveLength(1);
      expect(w.comments[0]).toMatch(/^@cy, .* Comments here don't answer it\./);
    }),
  );

  it.effect("a stranger's word in a thread, then something said: told how", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("dee"), kept("cy", "said")],
        threads: [thread("f1", { resolvedBy: "dee" })],
      });
      expect(yield* w.run).toEqual([{ kind: "nudged", pr: PR }]);
      expect(w.seen.some((s) => s.startsWith("threads"))).toBe(false);
    }),
  );

  it.effect("threads that answer nothing, then something said: told how", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("bo"), kept("cy", "said")],
        threads: [thread("f1")],
      });
      expect(yield* w.run).toEqual([{ kind: "nudged", pr: PR }]);
      // Read once: the PR and whether it is told.
      expect(w.seen.filter((s) => s === "told")).toEqual(["told"]);
    }),
  );
});

describe("the step's share of the wake's requests", () => {
  /** 50 people, none of whom may write, in each PR's threads. */
  const strangers = Array.from({ length: 50 }, (_, i) => kept(`s${i}`));
  const nine = Array.from({ length: 9 }, (_, i) => (i + 1) as PrNumber);
  const answer = (out: PassAnswer["replies"]): PassAnswer => ({
    due: [],
    posts: [],
    replies: out,
    limited: undefined,
    // The take found nothing: the replies alone say when.
    ran: { kind: "none" },
    question: undefined,
    own: undefined,
  });
  const under = <A, E>(run: Effect.Effect<A, E>, wake: { count: number; limit?: number }) =>
    Effect.provideService(run, RequestCount, wake);

  it.effect("spends 171 of a wake's 400 at most: the PR past it kept, the take's turn left", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: strangers,
        prs: nine,
        counted: true,
        perPr: true,
      });
      const wake = { count: 0, limit: 400 };
      const step = replies(w.d);
      const out = yield* under(step(NOW), wake);
      expect(out.map((r) => r.kind)).toEqual(["dropped", "dropped", "dropped", "spent"]);
      // The minute's share spent: read again at the window's end.
      expect(out.at(-1)).toEqual({ kind: "spent", pr: 4, until: NOW + REPLY_WINDOW_MS });
      expect([wake.count, w.cleared.length]).toEqual([171, 3]);
      // A later pass of the same wake: its share spent, nothing more read of GitHub.
      const seen = w.seen.length;
      expect(yield* under(step(NOW), wake)).toEqual([
        { kind: "spent", pr: 1, until: NOW + REPLY_WINDOW_MS },
      ]);
      expect(w.seen.slice(seen).some((s) => s.startsWith("canWrite"))).toBe(false);
    }),
  );

  it.effect("never spends the wake's last 100: what the earlier steps left, less the take's", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: strangers,
        prs: nine,
        counted: true,
        perPr: true,
      });
      // The ends and posts before it spent 250.
      const wake = { count: 250, limit: 400 };
      const out = yield* under(w.run, wake);
      expect(out).toEqual([
        { kind: "dropped", pr: 1, why: "by no one who may write" },
        // Only the wake's requests spent, not the minute's share: the next wake's, a gap on.
        { kind: "spent", pr: 2, until: NOW },
      ]);
      expect(wake.count).toBe(300);
    }),
  );

  it.effect("spent mid-PR: that PR's replies kept, the step held to the window's end", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: strangers,
        prs: nine,
        counted: true,
        perPr: true,
      });
      const wake = { count: 280, limit: 400 };
      expect(yield* under(w.run, wake)).toEqual([
        { kind: "spent", pr: 1, until: NOW + REPLY_WINDOW_MS },
      ]);
      expect([wake.count, w.cleared]).toEqual([300, []]);
    }),
  );

  it.effect("the heaviest PR, every writer check its replies may ask, fits one share", () =>
    Effect.gen(function* () {
      // 50 approvals, 50 requests for changes and 50 thread replies, none by a writer, 20 of the
      // reviews standing: a writer check for each that stands and for the first that does not,
      // 50 for the threads' people, and one comment.
      const heaviest = [
        ...Array.from({ length: 50 }, (_, i) => approval(`a${i}`)),
        ...Array.from({ length: 50 }, (_, i) => changes(`c${i}`, "n")),
        ...Array.from({ length: 50 }, (_, i) => kept(`t${i}`)),
      ];
      const w = world({
        review: ONE_ASK,
        replies: heaviest,
        prs: nine,
        counted: true,
        writers: [],
        standing: Array.from({ length: 20 }, (_, i) => ({
          login: `a${i + 1}`,
          state: "APPROVED",
          commit: Option.some(HEAD_SHA),
        })),
      });
      const wake = { count: 0, limit: 400 };
      const out = yield* under(w.run, wake);
      // The first PR taken whole: its 71 checks within the share; the next PR's people are the
      // same, so asked no more, and its review is told already.
      expect(out.slice(0, 2)).toEqual([
        { kind: "nudged", pr: 1 },
        { kind: "dropped", pr: 2, why: "by no one who may write" },
      ]);
      expect(w.seen.filter((s) => s.startsWith("canWrite")).length).toBe(1 + 20 + 50);
      expect(wake.count).toBe(71);
      // What the share leaves the take, at the least.
      expect(wake.limit - REPLY_REQUESTS_PER_WAKE).toBe(229);
    }),
  );

  it.effect("a wake already past its reserve: nothing spent, nothing read", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: strangers,
        prs: nine,
        counted: true,
        perPr: true,
      });
      const wake = { count: 300, limit: 400 };
      expect(yield* under(w.run, wake)).toEqual([{ kind: "spent", pr: 1, until: NOW }]);
      expect([wake.count, w.seen]).toEqual([300, ["replied 10"]]);
    }),
  );

  it.effect("drops the replies kept too long once a wake, and only where any is kept", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK });
      const step = replies(w.d);
      yield* step(NOW);
      yield* step(NOW + 1);
      expect(w.expired).toEqual([NOW]);
      // None kept: nothing dropped, the PRs read once.
      const none = world({ review: ONE_ASK, prs: [] });
      yield* replies(none.d)(NOW);
      expect([none.expired, none.seen]).toEqual([[], ["replied 10"]]);
      // Some dropped: which PRs read again; none dropped: not.
      const dropping = world({ review: ONE_ASK, expires: 2 });
      yield* replies(dropping.d)(NOW);
      expect(dropping.seen.filter((s) => s.startsWith("replied"))).toEqual([
        "replied 10",
        "replied 10",
      ]);
      expect(w.seen.filter((s) => s.startsWith("replied"))).toEqual(["replied 10", "replied 10"]);
    }),
  );

  it("the share covers one PR's bound by construction, and the take's reserve", () => {
    // Whether a reviewer may write, for the 20 whose reviews stand and one whose does not; for 50
    // people in its threads; a finding's answerer each of 25; 50 pages of threads, the PR and its
    // settings, its stack's listing, the App's login, a token, a comment.
    expect(STANDING_REVIEWS_READ).toBe(20);
    expect(REPLY_REQUESTS_PER_PR).toBe(20 + 1 + 50 + 25 + 50 + 2 + 1 + 1 + 1 + 1);
    expect(REPLY_REQUESTS_PER_WAKE).toBeGreaterThanOrEqual(REPLY_REQUESTS_PER_PR);
    expect(REPLY_REQUESTS_PER_WAKE).toBe(171);
    expect(REPLY_REQUESTS_PER_WAKE + TAKE_RESERVE_REQUESTS).toBeLessThanOrEqual(400);
  });

  it.effect(
    "the heaviest PR's replies, its threads' 50 pages too, taken in one wake, and the next PR's",
    () =>
      Effect.gen(function* () {
        const maint = (k: KeptReply) => k;
        const heaviest = [
          ...Array.from({ length: 50 }, (_, i) => approval(`a${i}`)),
          ...Array.from({ length: 50 }, (_, i) => changes(`c${i}`, "n")),
          ...Array.from({ length: 49 }, (_, i) => kept(`t${i}`)),
          maint(kept("maint")),
        ];
        const w = world({
          review: ONE_ASK,
          prs: [PR, 8 as PrNumber],
          repliesOf: (pr) => (pr === PR ? heaviest : [approval("maint")]),
          writers: ["maint"],
          counted: true,
          costs: (pr) => ({ pull: 1, told: 1, threads: pr === PR ? 50 : 1 }),
          threads: [thread("f1", { resolvedBy: "maint" })],
          standing: [{ login: "maint", state: "APPROVED", commit: Option.some(HEAD_SHA) }],
        });
        const wake = { count: 0, limit: 400 };
        expect(yield* under(w.run, wake)).toEqual([
          { kind: "answered", pr: PR, status: "approved" },
          { kind: "answered", pr: 8, status: "approved" },
        ]);
        // One writer check of the reviews that no longer stand, 50 of the threads' people, the PR,
        // its settings, 50 pages; then the next PR's two reads, its writer known.
        expect(wake.count).toBe(1 + 50 + 2 + 50 + 2);
      }),
  );

  it.effect(
    "a PR past one PR's bound with the whole share to itself: backed off, the PR behind it read at the window's end",
    () =>
      Effect.gen(function* () {
        const w = world({
          review: ONE_ASK,
          prs: [PR, 8 as PrNumber],
          replies: [kept("maint")],
          writers: ["maint"],
          counted: true,
          costs: (pr) => ({ pull: 1, told: 1, threads: pr === PR ? 300 : 1 }),
        });
        const wake = { count: 0, limit: 400 };
        const step = replies(w.d);
        const out = yield* under(step(NOW), wake);
        // No request for the PR behind it: read at the window's end, the first back off after.
        expect(out).toEqual([
          { kind: "failed", pr: PR, next: NOW + BACKOFF_FIRST_MS },
          { kind: "spent", pr: 8, until: NOW + REPLY_WINDOW_MS },
        ]);
        expect([wake.count, w.cleared]).toEqual([171, []]);
        expect(w.seen.filter((s) => s.endsWith(" 8"))).toEqual([]);
        expect(nextPass(answer(out), Option.none(), NOW)).toEqual({
          kind: "at",
          at: NOW + REPLY_WINDOW_MS,
        });
        // A later pass of the same wake, after the take's progress: nothing sooner, nothing read.
        const seen = w.seen.length;
        const later = yield* under(step(NOW + 1), wake);
        expect(later).toEqual([{ kind: "spent", pr: PR, until: NOW + REPLY_WINDOW_MS }]);
        expect(w.seen.slice(seen)).toEqual(["replied 10"]);
        // The window's end: the PR behind it read, the one backed off not.
        const after = w.seen.length;
        const next = { count: 0, limit: 400 };
        expect(yield* under(replies(w.d)(NOW + REPLY_WINDOW_MS), next)).toEqual([
          { kind: "unanswered", pr: 8 },
          { kind: "held", pr: PR, until: NOW + BACKOFF_FIRST_MS },
        ]);
        expect(w.seen.slice(after).filter((s) => s.endsWith(" 7"))).toEqual([]);
      }),
  );

  it.effect("a PR past one PR's bound alone: nothing read of it before its back-off ends", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        prs: [PR],
        replies: [kept("maint")],
        writers: ["maint"],
        counted: true,
        costs: () => ({ pull: 1, told: 1, threads: 300 }),
      });
      const wake = { count: 0, limit: 400 };
      const step = replies(w.d);
      const first = yield* under(step(NOW), wake);
      const second = yield* under(step(NOW + 1_000), wake);
      expect([first, second]).toEqual([
        [{ kind: "failed", pr: PR, next: NOW + BACKOFF_FIRST_MS }],
        [{ kind: "spent", pr: PR, until: NOW + REPLY_WINDOW_MS }],
      ]);
      expect(nextPass(answer(second), Option.none(), NOW + 1_000)).toEqual({
        kind: "at",
        at: NOW + REPLY_WINDOW_MS,
      });
      // The window's end: still backing off, nothing read; due when its back-off ends.
      const next = { count: 0, limit: 400 };
      const held = yield* under(replies(w.d)(NOW + REPLY_WINDOW_MS), next);
      expect(held).toEqual([{ kind: "held", pr: PR, until: NOW + BACKOFF_FIRST_MS }]);
      expect(next.count).toBe(0);
      expect(nextPass(answer(held), Option.none(), NOW + REPLY_WINDOW_MS)).toEqual({
        kind: "at",
        at: NOW + BACKOFF_FIRST_MS,
      });
    }),
  );

  it.effect(
    "a PR past what is left of the share, not the whole of it: spent, the step held to the window's end",
    () =>
      Effect.gen(function* () {
        for (const count of [200, 130]) {
          const w = world({
            review: ONE_ASK,
            prs: [PR],
            replies: [kept("maint")],
            writers: ["maint"],
            counted: true,
            costs: () => ({ pull: 1, told: 1, threads: 300 }),
          });
          // The wake's earlier steps spent `count`: 130 leaves one short of the whole share.
          const wake = { count, limit: 400 };
          const step = replies(w.d);
          const out = yield* under(step(NOW), wake);
          const spent = [{ kind: "spent", pr: PR, until: NOW + REPLY_WINDOW_MS }];
          expect(out).toEqual(spent);
          expect(nextPass(answer(out), Option.none(), NOW)).toEqual({
            kind: "at",
            at: NOW + REPLY_WINDOW_MS,
          });
          // Not backed off. A later pass of the same wake: held still, nothing read.
          expect(w.kept.value?.backoff).toEqual([]);
          expect(yield* under(step(NOW + 1), wake)).toEqual(spent);
        }
      }),
  );
});

describe("a review of the PR answers only as it stands, and only a review that asked before it", () => {
  it.effect("an approval no longer its author's standing review: no answer", () =>
    Effect.gen(function* () {
      for (const [why, standing] of [
        [
          "since asked for changes",
          [{ login: "bo", state: "CHANGES_REQUESTED", commit: Option.some(HEAD_SHA) }],
        ],
        ["dismissed, or not among those GitHub lists", []],
        [
          "of another commit since",
          [{ login: "bo", state: "APPROVED", commit: Option.some("c".repeat(40)) }],
        ],
        ["its commit not read", [{ login: "bo", state: "APPROVED", commit: Option.none() }]],
      ] as const) {
        const w = world({ review: FAILED, replies: [approval("bo")], standing });
        expect(yield* w.run, why).toEqual([{ kind: "dropped", pr: PR, why: "no longer stands" }]);
        expect([w.answers, w.comments], why).toEqual([[], []]);
        expect(w.cleared.length, why).toBe(1);
      }
      // Its author named in any case: it stands.
      const cased = world({
        review: FAILED,
        replies: [approval("bo")],
        standing: [{ login: "BO", state: "APPROVED", commit: Option.some(HEAD_SHA) }],
      });
      expect(yield* cased.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
    }),
  );

  it.effect("an approval and then a request for changes by one person: the request answers", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [approval("bo"), changes("bo", "rename it")],
        standing: [{ login: "bo", state: "CHANGES_REQUESTED", commit: Option.some(HEAD_SHA) }],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
      expect(w.answers[0]?.note).toBe("rename it");
    }),
  );

  it.effect("a reply heard before the review came to ask answers nothing, nor is told", () =>
    Effect.gen(function* () {
      for (const replies_ of [[approval("bo")], [kept("cy", "said")], [kept("bo")]]) {
        const w = world({
          review: ONE_ASK,
          replies: replies_,
          askedAt: 5,
          threads: [thread("f1", { resolvedBy: "bo" })],
        });
        expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "heard before it asked" }]);
        expect([w.answers, w.comments, w.cleared.length]).toEqual([[], [], 1]);
        expect(w.seen).toEqual(["replied 10", "replies 7"]);
      }
      // A review that said nothing of when it asked: none answers it.
      const unsaid = world({ review: ONE_ASK, replies: [approval("bo")], askedAt: null });
      expect(yield* unsaid.run).toEqual([
        { kind: "dropped", pr: PR, why: "heard before it asked" },
      ]);
      // Heard as it asked: it answers.
      const at = world({ review: ONE_ASK, replies: [approval("bo")], askedAt: 0 });
      expect(yield* at.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
    }),
  );
});

describe("what a review of the PR, and the PR told how, are held to", () => {
  it.effect("a commit shown only where it is one, whole: hex of 7 to 64, in any case", () =>
    Effect.gen(function* () {
      for (const [commit, shown] of [
        ["<b>x</b>abcdef0", "another commit"],
        ["abcdef0`<b>x</b>", "another commit"],
        ["abcdef", "another commit"],
        ["a".repeat(65), "another commit"],
        ["1234567", "`1234567`"],
        ["A".repeat(40), "`AAAAAAA`"],
      ] as const) {
        const w = world({ review: ONE_ASK, replies: [approval("bo", commit)] });
        yield* w.run;
        expect(w.comments[0], commit).toContain(`Your review is of ${shown}, but`);
      }
    }),
  );

  it.effect("the reviewed commit matched exactly: another case is another commit", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, replies: [approval("bo", HEAD_SHA.toUpperCase())] });
      expect(yield* w.run).toEqual([{ kind: "nudged", pr: PR }]);
      expect(w.answers).toEqual([]);
    }),
  );

  it.effect(
    "who may write, for a review of the PR too: logins checked, asked once in any case",
    () =>
      Effect.gen(function* () {
        const odd = world({
          review: ONE_ASK,
          replies: [approval("ann\u202e")],
          writers: ["ann\u202e"],
        });
        expect(yield* odd.run).toEqual([{ kind: "dropped", pr: PR, why: "by no one named" }]);
        expect(odd.seen.some((s) => s.startsWith("canWrite"))).toBe(false);
        const twice = world({
          review: ONE_ASK,
          replies: [approval("Ann"), approval("ANN")],
          writers: ["ann"],
          prs: [PR, 8 as PrNumber],
        });
        yield* twice.run;
        expect(twice.seen.filter((s) => s.startsWith("canWrite"))).toEqual(["canWrite Ann"]);
      }),
  );

  it.effect("an approval answers the asked findings alone", () =>
    Effect.gen(function* () {
      const w = world({
        review: record([judged("f1"), judged("s1", { asked: false, sentBack: true })]),
        replies: [approval("bo")],
      });
      yield* w.run;
      expect([...(w.answers[0]?.answers.keys() ?? [])]).toEqual(["f1"]);
      const failedOwed = world({
        review: record([judged("s1", { asked: false, sentBack: true })], "failed"),
        replies: [approval("bo")],
      });
      yield* failedOwed.run;
      expect(failedOwed.answers[0]?.answers).toEqual(new Map());
    }),
  );

  it.effect("a request's note trimmed before its cut and after its stripping", () =>
    Effect.gen(function* () {
      const long = world({ review: ONE_ASK, replies: [changes("bo", `   ${"x".repeat(4_001)}`)] });
      yield* long.run;
      expect(long.answers[0]?.note).toBe("x".repeat(4_000));
      const marked = world({ review: ONE_ASK, replies: [changes("bo", "\u200e  fix  \u200f")] });
      yield* marked.run;
      expect(marked.answers[0]?.note).toBe("fix");
    }),
  );

  it.effect("told already: the threads' outcome stands; the fence taken at the wake's time", () =>
    Effect.gen(function* () {
      const told = world({
        review: ONE_ASK,
        replies: [kept("bo"), kept("cy", "said")],
        threads: [thread("f1")],
        nudged: true,
      });
      expect(yield* told.run).toEqual([{ kind: "unanswered", pr: PR }]);
      const fresh = world({ review: ONE_ASK, replies: [kept("cy", "said")] });
      yield* fresh.run;
      expect(fresh.fencedAt).toEqual([NOW]);
    }),
  );

  it.effect("a review that asks, with no reply kept: no thread replied in", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, replies: [] });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "no thread replied in" }]);
    }),
  );
});

describe("each reply held to its own standing and its own time", () => {
  const at = (k: KeptReply, heardAt: number): KeptReply => ({ ...k, heardAt });
  const stands = (login: string, state: string, commit = HEAD_SHA) => ({
    login,
    state,
    commit: Option.some(commit),
  });

  it.effect("its author's login matched in any case, either way round", () =>
    Effect.gen(function* () {
      const w = world({
        review: FAILED,
        replies: [approval("BO")],
        writers: ["bo"],
        standing: [stands("bo", "APPROVED")],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
    }),
  );

  it.effect("a request for changes no longer standing answers nothing", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, replies: [changes("bo", "fix")], standing: [] });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "no longer stands" }]);
      expect(w.answers).toEqual([]);
    }),
  );

  it.effect("its commit matched exactly: another case does not stand", () =>
    Effect.gen(function* () {
      const w = world({
        review: FAILED,
        replies: [approval("bo")],
        standing: [stands("bo", "APPROVED", HEAD_SHA.toUpperCase())],
      });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "no longer stands" }]);
    }),
  );

  it.effect("one heard before the review asked is left out alone; one heard after it counts", () =>
    Effect.gen(function* () {
      // The older approval left out, the newer word told how.
      const older = world({
        review: ONE_ASK,
        replies: [at(approval("bo"), 4), at(kept("cy", "said"), 5)],
        askedAt: 5,
      });
      expect(yield* older.run).toEqual([{ kind: "nudged", pr: PR }]);
      expect(older.answers).toEqual([]);
      // An older word does not leave out the newer approval.
      const newer = world({
        review: ONE_ASK,
        replies: [at(kept("cy", "said"), 4), at(approval("bo"), 5)],
        askedAt: 5,
      });
      expect(yield* newer.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      // A millisecond before it asked is before.
      const edge = world({ review: ONE_ASK, replies: [at(approval("bo"), 4)], askedAt: 5 });
      expect(yield* edge.run).toEqual([{ kind: "dropped", pr: PR, why: "heard before it asked" }]);
    }),
  );

  it.effect("a review of the PR that no longer stands leaves the threads' outcome", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [approval("bo"), kept("bo")],
        standing: [],
        threads: [thread("f1")],
      });
      expect(yield* w.run).toEqual([{ kind: "unanswered", pr: PR }]);
    }),
  );
});

describe("a review of the PR: whether it stands is read before whether its reviewer may write", () => {
  /** The step over `replies`, each read and writer check one request on a wake of 400. */
  const checked = (
    replies: ReadonlyArray<KeptReply>,
    o: { standing?: ReadonlyArray<Standing>; nudged?: boolean; told?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies,
        writers: ["bo", "maint"],
        counted: true,
        costs: () => ({ pull: 1, told: 1, threads: 1 }),
        standing: o.standing ?? [],
        ...(o.nudged === undefined ? {} : { nudged: o.nudged }),
        ...(o.told === undefined ? {} : { told: o.told }),
      });
      const wake = { count: 0, limit: 400 };
      const out = yield* Effect.provideService(w.run, RequestCount, wake);
      return { out, w, requests: wake.count };
    });
  const stood = (login: string): Standing => ({
    login,
    state: "APPROVED",
    commit: Option.some(HEAD_SHA),
  });

  it.effect("a writer's review that stands: the PR read, then its writer checked, answered", () =>
    Effect.gen(function* () {
      const { out, w, requests } = yield* checked([approval("bo")], { standing: [stood("bo")] });
      expect(out).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      expect(w.seen.slice(2, 5)).toEqual(["pull 7", "told", "canWrite bo"]);
      expect(requests).toBe(3);
    }),
  );

  it.effect("a writer's review dismissed, or not among the 20 read: no answer, one check", () =>
    Effect.gen(function* () {
      for (const standing of [
        [],
        Array.from({ length: 20 }, (_, i) => stood(`w${i}`)),
      ] satisfies ReadonlyArray<ReadonlyArray<Standing>>) {
        const { out, w, requests } = yield* checked([approval("bo")], { standing });
        expect(out).toEqual([{ kind: "dropped", pr: PR, why: "no longer stands" }]);
        expect(w.seen.filter((s) => s.startsWith("canWrite"))).toEqual(["canWrite bo"]);
        expect([requests, w.comments]).toEqual([3, []]);
      }
    }),
  );

  it.effect("only the last 20 standing reviews are read: an earlier one does not stand", () =>
    Effect.gen(function* () {
      const standing = [stood("bo"), ...Array.from({ length: 20 }, (_, i) => stood(`w${i}`))];
      const { out } = yield* checked([approval("bo")], { standing });
      expect(out).toEqual([{ kind: "dropped", pr: PR, why: "no longer stands" }]);
    }),
  );

  it.effect("one by someone who may not write, alone: told only a writer may, as before", () =>
    Effect.gen(function* () {
      const { out, w, requests } = yield* checked([approval("cy")]);
      expect(out).toEqual([{ kind: "nudged", pr: PR }]);
      expect(w.comments[0]).toContain("only someone who can push to the repo may");
      expect(w.comments[0]).toMatch(/^@cy,/);
      // The PR, whether told, the writer check: as many as before, in another order.
      expect(requests).toBe(3);
    }),
  );

  it.effect("one by someone who may not write, the PR told already: the PR read first", () =>
    Effect.gen(function* () {
      const { out, w, requests } = yield* checked([approval("cy")], { nudged: true });
      expect(out).toEqual([{ kind: "dropped", pr: PR, why: "told already" }]);
      expect(w.seen.slice(2)).toEqual(["pull 7", "told", "canWrite cy", "nudgeReview"]);
      expect(requests).toBe(3);
      // Not told to merge: dropped before the fence is taken.
      const unlabeled = yield* checked([approval("cy")], { told: false });
      expect(unlabeled.out).toEqual([{ kind: "dropped", pr: PR, why: "not told to merge" }]);
      expect(unlabeled.w.seen.includes("nudgeReview")).toBe(false);
      expect(unlabeled.requests).toBe(2);
    }),
  );

  it.effect(
    "after a writer's review that no longer stands, a later one by someone who may not write is not told why",
    () =>
      Effect.gen(function* () {
        const { out, w, requests } = yield* checked([approval("bo"), approval("cy")]);
        expect(out).toEqual([{ kind: "dropped", pr: PR, why: "no longer stands" }]);
        expect(w.seen.filter((s) => s.startsWith("canWrite"))).toEqual(["canWrite bo"]);
        expect([requests, w.comments]).toEqual([3, []]);
      }),
  );

  it.effect(
    "after a writer's review that no longer stands, the next reply that could not answer is the one told",
    () =>
      Effect.gen(function* () {
        for (const [last, said] of [
          [kept("dee", "said"), "Comments here don't answer it."],
          [approval("dee", "c".repeat(40)), "Your review is of `ccccccc`"],
        ] as const) {
          const { out, w } = yield* checked([approval("bo"), approval("cy"), last]);
          expect(out).toEqual([{ kind: "nudged", pr: PR }]);
          expect(w.comments[0]).toMatch(/^@dee,/);
          expect(w.comments[0]).toContain(said);
          expect(w.seen.filter((s) => s.startsWith("canWrite"))).toEqual(["canWrite bo"]);
        }
      }),
  );

  it.effect(
    "something said before a review that does not stand: no writer check, the one who said told",
    () =>
      Effect.gen(function* () {
        const { out, w } = yield* checked([kept("dee", "said"), approval("cy")]);
        expect(out).toEqual([{ kind: "nudged", pr: PR }]);
        expect(w.comments[0]).toMatch(/^@dee,/);
        expect(w.seen.filter((s) => s.startsWith("canWrite"))).toEqual([]);
      }),
  );

  it.effect(
    "a standing review whose reviewer may not write: no answer, told only a writer may",
    () =>
      Effect.gen(function* () {
        const { out, w } = yield* checked([approval("cy")], { standing: [stood("cy")] });
        expect(out).toEqual([{ kind: "nudged", pr: PR }]);
        expect(w.comments[0]).toMatch(/^@cy,/);
        expect(w.answers).toEqual([]);
      }),
  );

  it.effect(
    "at most a writer check for each review that stands and one for one that does not: 21, reached",
    () =>
      Effect.gen(function* () {
        // A writer's review that no longer stands first, then 20 that stand by people GitHub's
        // permission read says may not write, then 79 more that do not stand.
        const standing = Array.from({ length: 20 }, (_, i) => stood(`s${i}`));
        const { out, w, requests } = yield* checked(
          [
            approval("bo"),
            ...standing.map((s) => approval(s.login)),
            ...Array.from({ length: 29 }, (_, i) => approval(`x${i}`)),
            ...Array.from({ length: 50 }, (_, i) => changes(`y${i}`, "n")),
          ],
          { standing },
        );
        expect(w.seen.filter((s) => s.startsWith("canWrite")).length).toBe(
          STANDING_REVIEWS_READ + 1,
        );
        expect(out).toEqual([{ kind: "nudged", pr: PR }]);
        expect(w.comments[0]).toMatch(/^@s0,/);
        expect(requests).toBe(2 + STANDING_REVIEWS_READ + 1);
      }),
  );

  it.effect("a bot's review: no writer check sent, no answer, no one told", () =>
    Effect.gen(function* () {
      const { out, w } = yield* checked([approval("ci[bot]")], { standing: [stood("ci[bot]")] });
      expect(out).toEqual([{ kind: "dropped", pr: PR, why: "by no one named" }]);
      expect(w.seen.filter((s) => s.startsWith("canWrite"))).toEqual([]);
      expect(w.comments).toEqual([]);
    }),
  );
});

describe("the replies' pace, kept with the repo", () => {
  /**
   * A repo's replies over wakes: each PR's one thread reply costs `need` requests to take, and is
   * cleared once taken. The step is built afresh for every wake, as the object is: nothing but
   * the pace kept carries from one wake to the next.
   */
  const repo = (need: (pr: PrNumber) => number, heard: ReadonlyArray<PrNumber>) => {
    const kept: Array<PrNumber> = [...heard];
    const box = paceKept();
    let clock = NOW;
    const sent: Array<{ readonly at: number; readonly pr: PrNumber }> = [];
    const done = new Map<PrNumber, number>();
    let current = PR;
    const spend = (n: number) =>
      Effect.forEach(
        Array.from({ length: n }),
        () =>
          RequestCount.use((c) => {
            if (c.limit !== undefined && c.count >= c.limit)
              return Effect.fail(new GitHubBudgetExceeded(c.limit));
            c.count += 1;
            sent.push({ at: clock, pr: current });
            return Effect.void;
          }),
        { discard: true },
      );
    const d: RepliesDeps = {
      agentAnswers: false,
      replied: (limit, order) =>
        Effect.sync(() => {
          const later = (p: PrNumber) => order?.overran.indexOf(p) ?? -1;
          return kept
            .filter((p) => !order?.held.includes(p))
            .sort((a, b) => later(a) - later(b))
            .slice(0, limit);
        }),
      replies: (pr) =>
        Effect.sync(() => {
          current = pr;
          return [kept_("maint", pr)];
        }),
      clear: (taken) =>
        Effect.sync(() => {
          for (const t of taken) {
            kept.splice(kept.indexOf(t.fact.pr), 1);
            done.set(t.fact.pr, clock);
          }
          return taken.length;
        }),
      expire: () => Effect.succeed(0),
      stillReplied: (prs) => Effect.succeed(prs.filter((p) => kept.includes(p))),
      pace: Effect.sync(() => {
        box.reads += 1;
        return box.value;
      }),
      setPace: (pace) =>
        Effect.sync(() => {
          box.writes += 1;
          box.value = pace;
        }),
      repo: "o/r",
      store: {
        latestReview: () => Effect.succeed(Option.some(ONE_ASK)),
        answerReview: () => Effect.succeed(true),
        nudgeReview: () => Effect.succeed(false),
        releaseNudge: () => Effect.void,
      } as unknown as RepliesDeps["store"],
      pull: () =>
        Effect.succeed({ now: { trunk: "main" } as never, author: Option.none(), standing: [] }),
      told: () => Effect.succeed({ requested: true } as never),
      // A writer's word, then the threads: the rest of the PR's cost.
      threads: (pr) => Effect.as(spend(need(pr) - 1), []),
      canWrite: () => Effect.as(spend(1), true),
      mention: Effect.succeed(MENTION),
      comment: () => Effect.void,
      askedAt: () => Effect.succeed(Option.some(0)),
    };
    /** A wake at `at`: the step built afresh, `passes` passes of it, on a wake of 400. */
    const wake = (at: number, passes = 1) =>
      Effect.gen(function* () {
        clock = at;
        const step = replies(d);
        const count = { count: 0, limit: 400 };
        const outs: Array<ReadonlyArray<ReplyOutcome>> = [];
        for (let i = 0; i < passes; i++)
          outs.push(yield* Effect.provideService(step(at), RequestCount, count));
        return outs;
      });
    return { d, kept, box, sent, done, wake };
  };
  const kept_ = (by: string, pr: PrNumber) => kept(by, "thread", pr);
  /** The requests sent in each window, by its start as the pace kept it. */
  const perWindow = (
    sent: ReadonlyArray<{ readonly at: number }>,
    starts: ReadonlyArray<number>,
  ): Array<number> =>
    starts.map((s) => sent.filter((r) => r.at >= s && r.at < s + REPLY_WINDOW_MS).length);

  for (const every of [15_000, 1_000])
    it.effect(
      `woken every ${every / 1000} s, a PR heard each minute: no window spends past the share, and a PR needing most of one, behind another, is taken`,
      () =>
        Effect.gen(function* () {
          // PR 1 needs 100, PR 2 behind it 150; another of 120 heard each minute.
          const need = (pr: PrNumber) => (pr === 1 ? 100 : pr === 2 ? 150 : 120);
          const r = repo(need, [1 as PrNumber, 2 as PrNumber]);
          const starts = new Set<number>();
          for (let t = NOW; t < NOW + 8 * 60_000; t += every) {
            if ((t - NOW) % 60_000 === 0 && t > NOW && t < NOW + 5 * 60_000)
              r.kept.push((100 + (t - NOW) / 60_000) as PrNumber);
            yield* r.wake(t, 5);
            if (r.box.value !== undefined) starts.add(r.box.value.start);
          }
          // Every PR heard is taken, the one behind the first within the next window.
          expect(r.kept).toEqual([]);
          expect(r.done.get(2 as PrNumber)).toBeLessThanOrEqual(NOW + REPLY_WINDOW_MS + every);
          // Never more than the share in a window, nor more than a share a minute over the eight.
          for (const n of perWindow(r.sent, [...starts]))
            expect(n).toBeLessThanOrEqual(REPLY_REQUESTS_PER_WAKE);
          expect(r.sent.length).toBeLessThanOrEqual(8 * REPLY_REQUESTS_PER_WAKE);
        }),
    );

  it.effect(
    "a flood heard every 15 s for ten minutes: at most a share in each minute's window, and near it",
    () =>
      Effect.gen(function* () {
        const r = repo(() => 100, [1 as PrNumber]);
        let next = 2;
        for (let t = NOW; t < NOW + 10 * 60_000; t += 15_000) {
          r.kept.push(next++ as PrNumber);
          yield* r.wake(t);
        }
        expect(r.sent.length).toBeLessThanOrEqual(10 * REPLY_REQUESTS_PER_WAKE);
        // Each window takes one PR whole at the least.
        expect(r.done.size).toBeGreaterThanOrEqual(10);
      }),
  );

  it.effect(
    "the window's share spent to the last request by PRs taken: held to its end, not a gap on",
    () =>
      Effect.gen(function* () {
        const r = repo(
          (pr) => (pr === 1 ? REPLY_REQUESTS_PER_WAKE : 10),
          [1 as PrNumber, 2 as PrNumber],
        );
        const [out] = yield* r.wake(NOW);
        expect(out).toEqual([
          { kind: "unanswered", pr: 1 },
          { kind: "spent", pr: 2, until: NOW + REPLY_WINDOW_MS },
        ]);
        yield* r.wake(NOW + 15_000);
        expect(r.sent.length).toBe(REPLY_REQUESTS_PER_WAKE);
      }),
  );

  it.effect(
    "a PR that ran out before, behind one read first: not read on what is left, taken with the next window whole",
    () =>
      Effect.gen(function* () {
        const r = repo((pr) => (pr === 1 ? 160 : 50), [1 as PrNumber, 2 as PrNumber]);
        // PR 1's back-off ended: read after PR 2, which never ran out so.
        r.box.value = {
          start: NOW - REPLY_WINDOW_MS,
          spent: 0,
          hold: 0,
          backoff: [{ pr: 1 as PrNumber, n: 1, until: NOW - 1 }],
        };
        const [out] = yield* r.wake(NOW);
        expect(out).toEqual([
          { kind: "unanswered", pr: 2 },
          { kind: "spent", pr: 1, until: NOW + REPLY_WINDOW_MS },
        ]);
        expect(r.sent.filter((s) => s.pr === 1)).toEqual([]);
        yield* r.wake(NOW + REPLY_WINDOW_MS);
        expect(r.kept).toEqual([]);
        expect(r.box.value?.backoff).toEqual([]);
      }),
  );

  /** A world whose threads read is refused, where the step asks for the floor, while `low`. */
  const floored = (low: { on: boolean }, reset: number) => {
    const w = world({
      review: ONE_ASK,
      prs: [PR, 8 as PrNumber],
      writers: ["ann"],
      counted: true,
      costs: () => ({ pull: 1, told: 1, threads: 1 }),
    });
    const d: RepliesDeps = {
      ...w.d,
      threads: (pr) =>
        Effect.flatMap(AllowanceFloor, (asked) =>
          asked && low.on
            ? Effect.fail(new GitHubFloored({ pool: "graphql", remaining: 9, limit: 5_000, reset }))
            : w.d.threads(pr),
        ),
    };
    return { w, d };
  };

  it.effect(
    "the installation's allowance low: replies kept, no back-off, the take's turn kept, nothing sent until the pool's reset",
    () =>
      Effect.gen(function* () {
        const low = { on: true };
        const reset = NOW + 20 * 60_000;
        const { w, d } = floored(low, reset);
        const wake = (at: number) =>
          Effect.provideService(replies(d)(at), RequestCount, { count: 0, limit: 400 });
        const out = yield* wake(NOW);
        expect(out).toEqual([{ kind: "spent", pr: PR, until: reset }]);
        expect(w.cleared).toEqual([]);
        expect(w.kept.value).toMatchObject({ hold: reset, backoff: [] });
        // Not a limit of the pass: the take goes on; due again at the reset.
        const pass: PassAnswer = {
          due: [],
          posts: [],
          replies: out,
          limited: undefined,
          ran: { kind: "none" },
          question: undefined,
          own: undefined,
        };
        expect(nextPass(pass, Option.none(), NOW)).toEqual({ kind: "at", at: reset });
        // Each wake before it, the step rebuilt from the store alone: nothing sent.
        const seen = w.seen.length;
        const held = yield* wake(NOW + 5 * 60_000);
        expect(held).toEqual([{ kind: "spent", pr: PR, until: reset }]);
        expect(w.seen.slice(seen)).toEqual(["replied 10"]);
        // At the reset, the allowance again: read.
        low.on = false;
        expect((yield* wake(reset)).map((o) => o.kind)).toEqual(["unanswered", "unanswered"]);
      }),
  );

  it.effect("a pool's reset past the most: held no further than the most, kept as held", () =>
    Effect.gen(function* () {
      const { w, d } = floored({ on: true }, NOW + 9 * REPLIES_HOLD_MOST_MS);
      const out = yield* Effect.provideService(replies(d)(NOW), RequestCount, {
        count: 0,
        limit: 400,
      });
      // The wake's time too, not only the hold kept.
      expect(out).toEqual([{ kind: "spent", pr: PR, until: NOW + REPLIES_HOLD_MOST_MS }]);
      expect(w.kept.value?.hold).toBe(NOW + REPLIES_HOLD_MOST_MS);
    }),
  );

  it.effect(
    "the floor's hold is said once, as it begins, with the pool and what is left of it",
    () =>
      Effect.gen(function* () {
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        const reset = NOW + 20 * 60_000;
        const { d } = floored({ on: true }, reset);
        for (const at of [NOW, NOW + 60_000])
          yield* Effect.provideService(replies(d)(at), RequestCount, { count: 0, limit: 400 }).pipe(
            Effect.provide(logged),
          );
        const held = logs.filter((l) => l.includes("are held"));
        expect(held.length).toBe(1);
        for (const part of [
          "repo=o/r",
          `pr=${PR}`,
          "pool=graphql",
          "remaining=9",
          "limit=5000",
          `until=${reset}`,
        ])
          expect(held[0]).toContain(part);
      }),
  );

  it.effect("a hold is said once, as it begins: not by each pass or wake it holds", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const r = repo(() => 100, [1 as PrNumber, 2 as PrNumber, 3 as PrNumber]);
      yield* r.wake(NOW, 3).pipe(Effect.provide(logged));
      yield* r.wake(NOW + 15_000, 3).pipe(Effect.provide(logged));
      const held = logs.filter((l) => l.includes("are held"));
      expect(held.length).toBe(1);
      expect(held[0]).toContain("repo=o/r");
      expect(held[0]).toContain(`until=${NOW + REPLY_WINDOW_MS}`);
    }),
  );

  it.effect(
    "a PR run out on less than the whole share is taken whole at the next window, never again part way",
    () =>
      Effect.gen(function* () {
        const r = repo((pr) => (pr === 1 ? 100 : 150), [1 as PrNumber, 2 as PrNumber]);
        // Woken each second: the first window spends 171 (100, then 71 of PR 2's 150), then holds.
        for (let t = NOW; t < NOW + REPLY_WINDOW_MS; t += 1_000) yield* r.wake(t);
        expect(r.sent.length).toBe(REPLY_REQUESTS_PER_WAKE);
        expect(r.kept).toEqual([2]);
        // The next window: PR 2 whole, once.
        for (let t = NOW + REPLY_WINDOW_MS; t < NOW + 2 * REPLY_WINDOW_MS; t += 1_000)
          yield* r.wake(t);
        expect(r.kept).toEqual([]);
        expect(r.sent.filter((s) => s.at >= NOW + REPLY_WINDOW_MS).length).toBe(150);
      }),
  );

  for (const k of [1, 10])
    it.effect(
      `behind ${k} PR${k === 1 ? "" : "s"} past one PR's bound: a PR never run out so read within ${k} window${k === 1 ? "" : "s"}, and each backs off 2, 4, 8, 16, 32 and 60 minutes`,
      () =>
        Effect.gen(function* () {
          const over = Array.from({ length: k }, (_, i) => (i + 1) as PrNumber);
          const fresh = 100 as PrNumber;
          const r = repo((pr) => (pr === fresh ? 50 : 300), [...over, fresh]);
          for (let t = NOW; t < NOW + 3 * 3_600_000; t += 15_000) yield* r.wake(t);
          expect(r.done.get(fresh)).toBeLessThanOrEqual(NOW + k * REPLY_WINDOW_MS + 15_000);
          // Each over-bound PR's tries: the first at once or a window on per PR ahead of it,
          // then each back-off, give or take the wakes' 15 s and the windows the others take.
          const gaps = [2, 4, 8, 16, 32, 60, 60].map((m) => m * 60_000);
          for (const pr of over) {
            // Its tries with the whole share: one on less than that is no overrun, no back-off.
            const tries = [...new Set(r.sent.filter((s) => s.pr === pr).map((s) => s.at))].filter(
              (at) =>
                r.sent.filter((s) => s.pr === pr && s.at === at).length === REPLY_REQUESTS_PER_WAKE,
            );
            for (const [i, gap] of gaps.entries()) {
              const was = tries[i];
              const next = tries[i + 1];
              if (was === undefined || next === undefined) break;
              expect(next - was, `PR ${pr}, try ${i + 2}`).toBeGreaterThanOrEqual(gap);
              expect(next - was, `PR ${pr}, try ${i + 2}`).toBeLessThanOrEqual(
                gap + k * REPLY_WINDOW_MS + 15_000,
              );
            }
            expect(tries.length).toBeGreaterThanOrEqual(7);
          }
        }),
    );

  for (const k of [101, 150])
    it.effect(
      `behind ${k} PRs past one PR's bound: none gives way, a PR never run out so read within ${k} windows, and each one's back-off only rises`,
      () =>
        Effect.gen(function* () {
          const over = Array.from({ length: k }, (_, i) => (i + 1) as PrNumber);
          const fresh = 1_000 as PrNumber;
          const r = repo((pr) => (pr === fresh ? 50 : 300), [...over, fresh]);
          const steps = new Map<PrNumber, number>();
          for (let t = NOW; t < NOW + 8 * 3_600_000; t += REPLY_WINDOW_MS) {
            yield* r.wake(t);
            for (const b of r.box.value?.backoff ?? []) {
              expect(b.n, `PR ${b.pr}`).toBeGreaterThanOrEqual(steps.get(b.pr) ?? 0);
              steps.set(b.pr, b.n);
            }
          }
          expect(r.done.get(fresh)).toBeLessThanOrEqual(NOW + k * REPLY_WINDOW_MS);
          // Every over-bound PR keeps its place, and its back-off rose.
          expect(r.box.value?.backoff.length).toBe(k);
          for (const pr of over) expect(steps.get(pr), `PR ${pr}`).toBeGreaterThanOrEqual(2);
          // Each of its tries with the whole share no sooner than its back-off.
          const gaps = [2, 4, 8, 16, 32, 60].map((m) => m * 60_000);
          const sent = new Map<string, number>();
          for (const x of r.sent)
            sent.set(`${x.pr}@${x.at}`, (sent.get(`${x.pr}@${x.at}`) ?? 0) + 1);
          const tries = new Map<PrNumber, Array<number>>();
          for (const [key, n] of sent) {
            const [pr, at] = key.split("@").map(Number) as [PrNumber, number];
            if (n === REPLY_REQUESTS_PER_WAKE) tries.set(pr, [...(tries.get(pr) ?? []), at]);
          }
          for (const [pr, at] of tries)
            for (const [i, gap] of gaps.entries()) {
              const [was, next] = [at[i], at[i + 1]];
              if (was === undefined || next === undefined) break;
              expect(next - was, `PR ${pr}, try ${i + 2}`).toBeGreaterThanOrEqual(gap);
            }
        }),
      60_000,
    );

  for (const [what, then] of [
    ["an hour", NOW + REPLIES_HOLD_MOST_MS],
    ["a day", NOW + 24 * REPLIES_HOLD_MOST_MS],
    ["to a time far past any", 1e15],
  ] as const)
    it.effect(
      `a clock stepped back ${what}, holding or backing off: the most kept as first read, the replies read an hour on`,
      () =>
        Effect.gen(function* () {
          for (const holding of [true, false]) {
            const w = world({ review: ONE_ASK, prs: [PR], writers: ["ann"] });
            w.kept.value = holding
              ? { start: then, spent: 171, hold: then + REPLY_WINDOW_MS, backoff: [] }
              : { start: NOW, spent: 0, hold: 0, backoff: [{ pr: PR, n: 3, until: then }] };
            const first = yield* replies(w.d)(NOW);
            expect(first.map((o) => o.kind)).toEqual([holding ? "spent" : "held"]);
            // Kept as read: an hour from when it was first read, not from each read after.
            expect(holding ? w.kept.value?.hold : w.kept.value?.backoff[0]?.until).toBe(
              NOW + REPLIES_HOLD_MOST_MS,
            );
            const second = yield* replies(w.d)(NOW + REPLIES_HOLD_MOST_MS);
            expect(
              second.map((o) => o.kind),
              String(holding),
            ).toEqual(["unanswered"]);
          }
        }),
    );

  it.effect("a PR past its bound again: the window cooled, backed off four minutes", () =>
    Effect.gen(function* () {
      const r = repo(() => 300, [1 as PrNumber]);
      yield* r.wake(NOW);
      const again = NOW + BACKOFF_FIRST_MS;
      const [out] = yield* r.wake(again);
      expect(out).toEqual([{ kind: "failed", pr: 1, next: again + 2 * BACKOFF_FIRST_MS }]);
      expect(r.box.value).toMatchObject({
        start: again,
        hold: again + REPLY_WINDOW_MS,
        backoff: [{ pr: 1, n: 2, until: again + 2 * BACKOFF_FIRST_MS }],
      });
    }),
  );

  it.effect(
    "a PR that ran out before, its back-off ended, the window whole but the wake's room not: the next wake's, nothing read",
    () =>
      Effect.gen(function* () {
        const w = world({ review: ONE_ASK, prs: [PR], writers: ["ann"], counted: true });
        w.kept.value = {
          start: NOW,
          spent: 0,
          hold: 0,
          backoff: [{ pr: PR, n: 1, until: NOW - 1 }],
        };
        const wake = { count: 200, limit: 400 };
        expect(yield* Effect.provideService(w.run, RequestCount, wake)).toEqual([
          { kind: "spent", pr: PR, until: NOW },
        ]);
        expect(wake.count).toBe(200);
      }),
  );

  for (const [how, cut] of [
    ["fails", Effect.die("cut short")],
    ["is interrupted", Effect.interrupt],
  ] as const)
    it.effect(`a pass that ${how} part way: what it spent kept`, () =>
      Effect.gen(function* () {
        const w = world({
          review: ONE_ASK,
          prs: [PR, 8 as PrNumber],
          writers: ["ann"],
          counted: true,
          costs: () => ({ pull: 0, told: 0, threads: 99 }),
        });
        const d = { ...w.d, replies: (pr: PrNumber) => (pr === 8 ? cut : w.d.replies(pr)) };
        const exit = yield* Effect.exit(
          Effect.provideService(replies(d)(NOW), RequestCount, { count: 0, limit: 400 }),
        );
        expect(exit._tag).toBe("Failure");
        expect(w.kept.value).toMatchObject({ start: NOW, spent: 100 });
        expect(w.kept.writes).toBe(1);
      }),
    );

  it.effect("a clock stepped back: no hold or back-off kept past the most, no window ahead", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, prs: [PR, 8 as PrNumber], writers: ["ann"] });
      const far = NOW + 10 * REPLIES_HOLD_MOST_MS;
      w.kept.value = { start: far, spent: 171, hold: far, backoff: [{ pr: 8, n: 1, until: far }] };
      const out = yield* replies(w.d)(NOW);
      expect(out).toEqual([
        { kind: "spent", pr: PR, until: NOW + REPLIES_HOLD_MOST_MS },
        { kind: "held", pr: 8, until: NOW + REPLIES_HOLD_MOST_MS },
      ]);
      // Read as the step reads it: the window opened at now, nothing spent in it.
      expect(paceAt(w.kept.value, NOW)).toEqual({
        start: NOW,
        spent: 0,
        hold: NOW + REPLIES_HOLD_MOST_MS,
        backoff: [{ pr: 8, n: 1, until: NOW + REPLIES_HOLD_MOST_MS }],
      });
    }),
  );

  it.effect("a clock stepped forward: a hold and a back-off past are due, a new window whole", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, prs: [PR, 8 as PrNumber], writers: ["ann"] });
      const past = NOW - 10 * REPLIES_HOLD_MOST_MS;
      w.kept.value = {
        start: past,
        spent: 171,
        hold: past,
        backoff: [{ pr: 8, n: 3, until: past }],
      };
      const out = yield* replies(w.d)(NOW);
      // Both read, the one that overran after the other; its back-off ended, not yet released.
      expect(out.map((o) => o.pr)).toEqual([PR, 8]);
      expect(w.kept.value).toMatchObject({ start: NOW, hold: past, backoff: [] });
    }),
  );

  it.effect("a PR backing off whose replies all expired: released, the pace written once", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        prs: [PR],
        writers: ["ann"],
        expires: 2,
        stillReplied: [PR],
      });
      w.kept.value = {
        start: NOW,
        spent: 0,
        hold: 0,
        backoff: [
          { pr: 8, n: 2, until: NOW + 60_000 },
          { pr: PR, n: 1, until: NOW + 60_000 },
        ],
      };
      yield* replies(w.d)(NOW);
      expect(w.kept.value?.backoff).toEqual([{ pr: PR, n: 1, until: NOW + 60_000 }]);
      expect(w.kept.writes).toBe(1);
    }),
  );

  for (const [how, cut] of [
    ["dies", Effect.die("cut short")],
    ["is interrupted", Effect.interrupt],
  ] as const)
    for (const second of [false, true])
      it.effect(
        `a pass that ${how} in the middle of its ${second ? "second" : "first"} PR, requests sent: all of them kept, the window's next wake spending only what is left`,
        () =>
          Effect.gen(function* () {
            // The first PR sends 50 and is taken; the one cut short sends 100 before it ends.
            let rest = false;
            const w = world({
              review: ONE_ASK,
              prs: second ? [PR, 8 as PrNumber] : [8 as PrNumber],
              repliesOf: (pr) => [kept(pr === PR ? "ann" : "bo", "thread", pr)],
              counted: true,
              costs: (pr) => ({ pull: 0, told: 0, threads: rest ? 300 : pr === PR ? 49 : 99 }),
            });
            const d = {
              ...w.d,
              threads: (pr: PrNumber) =>
                pr === 8 && !rest ? Effect.andThen(w.d.threads(pr), cut) : w.d.threads(pr),
            };
            const first = { count: 0, limit: 400 };
            const exit = yield* Effect.exit(
              Effect.provideService(replies(d)(NOW), RequestCount, first),
            );
            const sent = second ? 150 : 100;
            expect([exit._tag, first.count]).toEqual(["Failure", sent]);
            expect(w.kept.value?.spent).toBe(sent);
            // The next wake, in the same window: what is left of the share, and no more.
            rest = true;
            const next = { count: 0, limit: 400 };
            yield* Effect.provideService(replies(d)(NOW + 5_000), RequestCount, next);
            expect(next.count).toBe(REPLY_REQUESTS_PER_WAKE - sent);
          }),
      );

  it.effect(
    "a hold, or a back-off, stored at exactly the most ahead: not clamped, nothing written",
    () =>
      Effect.gen(function* () {
        const most = NOW + REPLIES_HOLD_MOST_MS;
        for (const pace of [
          { start: NOW, spent: 171, hold: most, backoff: [] },
          { start: NOW, spent: 0, hold: 0, backoff: [{ pr: PR, n: 6, until: most }] },
        ]) {
          const w = world({ review: ONE_ASK, prs: [PR], writers: ["ann"] });
          w.kept.value = pace;
          expect((yield* replies(w.d)(NOW)).map((o) => o.kind)).toEqual([
            pace.hold === most ? "spent" : "held",
          ]);
          expect(w.kept.writes).toBe(0);
        }
      }),
  );

  it.effect(
    "the list at its most, one more past its bound whose replies went meanwhile: not added, the row still read, no back-off lost",
    () =>
      Effect.gen(function* () {
        const others = Array.from({ length: REPLIES_BACKOFF_MOST }, (_, i) => ({
          pr: (101 + i) as PrNumber,
          n: 2,
          until: NOW - 1,
        }));
        const w = world({
          review: ONE_ASK,
          prs: [PR],
          writers: ["ann"],
          counted: true,
          costs: () => ({ pull: 1, told: 1, threads: 300 }),
          stillReplied: others.map((b) => b.pr),
        });
        w.kept.value = { start: NOW - REPLY_WINDOW_MS, spent: 0, hold: 0, backoff: others };
        const out = yield* Effect.provideService(replies(w.d)(NOW), RequestCount, {
          count: 0,
          limit: 400,
        });
        expect(out).toEqual([{ kind: "spent", pr: PR, until: NOW + REPLY_WINDOW_MS }]);
        expect(w.kept.value?.backoff).toEqual(others);
        expect(paceOf(JSON.stringify(w.kept.value))).toEqual(w.kept.value);
      }),
  );

  it.effect(
    "a later pass of the wake that fails before reading the pace writes nothing of an earlier one's",
    () =>
      Effect.gen(function* () {
        const w = world({
          review: ONE_ASK,
          prs: [PR],
          writers: ["ann"],
          counted: true,
          costs: () => ({ pull: 1, told: 1, threads: 1 }),
        });
        let calls = 0;
        const d = {
          ...w.d,
          replied: (limit: number, order?: Parameters<RepliesDeps["replied"]>[1]) =>
            ++calls > 1
              ? Effect.fail(new GitHubFailed({ reason: "down" }))
              : w.d.replied(limit, order),
        };
        const step = replies(d);
        const wake = { count: 0, limit: 400 };
        yield* Effect.provideService(step(NOW), RequestCount, wake);
        expect(w.kept.writes).toBe(1);
        const exit = yield* Effect.exit(Effect.provideService(step(NOW + 1), RequestCount, wake));
        expect([exit._tag, w.kept.writes]).toEqual(["Failure", 1]);
      }),
  );

  it.effect("PRs backing off, none read: the wake's time the soonest back-off's end", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, prs: [PR, 8 as PrNumber], writers: ["ann"] });
      w.kept.value = {
        start: NOW,
        spent: 0,
        hold: 0,
        backoff: [
          { pr: PR, n: 2, until: NOW + 9 * 60_000 },
          { pr: 8 as PrNumber, n: 1, until: NOW + 2 * 60_000 },
        ],
      };
      expect(yield* replies(w.d)(NOW)).toEqual([{ kind: "held", pr: 8, until: NOW + 2 * 60_000 }]);
    }),
  );

  for (const already of [false, true])
    it.effect(
      `100 PRs backing off, one more ${already ? "already among them" : "not"} past its bound: ${already ? "none dropped, nothing asked" : "those with no reply kept dropped first"}`,
      () =>
        Effect.gen(function* () {
          const w = world({
            review: ONE_ASK,
            prs: [PR],
            writers: ["ann"],
            counted: true,
            costs: () => ({ pull: 1, told: 1, threads: 300 }),
            stillReplied: [PR, 102 as PrNumber],
          });
          const others = Array.from({ length: 100 - (already ? 1 : 0) }, (_, i) => ({
            pr: (101 + i) as PrNumber,
            n: 1,
            until: NOW - 1,
          }));
          w.kept.value = {
            start: NOW - REPLY_WINDOW_MS,
            spent: 0,
            hold: 0,
            backoff: already ? [...others, { pr: PR, n: 1, until: NOW - 1 }] : others,
          };
          let asked = 0;
          const d = {
            ...w.d,
            stillReplied: (prs: ReadonlyArray<PrNumber>) =>
              Effect.suspend(() => {
                asked += 1;
                return w.d.stillReplied(prs);
              }),
          };
          yield* Effect.provideService(replies(d)(NOW), RequestCount, { count: 0, limit: 400 });
          const left = w.kept.value?.backoff.map((b) => b.pr) ?? [];
          if (already) {
            expect([asked, left.length]).toEqual([0, 100]);
          } else {
            expect(asked).toBe(1);
            expect(left).toEqual([102, PR]);
          }
        }),
    );

  it.effect("a PR whose back-off ended, taken: no longer backing off", () =>
    Effect.gen(function* () {
      const w = world({ review: ONE_ASK, prs: [PR], writers: ["ann"] });
      // Its back-off ends as the wake comes: read.
      w.kept.value = { start: NOW, spent: 0, hold: 0, backoff: [{ pr: PR, n: 4, until: NOW }] };
      expect((yield* replies(w.d)(NOW))[0]?.kind).not.toBe("held");
      expect(w.kept.value?.backoff).toEqual([]);
    }),
  );

  it.effect(
    "none kept: the pace neither read nor written; kept and nothing sent: read, not written",
    () =>
      Effect.gen(function* () {
        const none = world({ review: ONE_ASK, prs: [] });
        yield* replies(none.d)(NOW);
        expect([none.kept.reads, none.kept.writes]).toEqual([0, 0]);
        // Held: read, nothing sent, nothing written.
        const held = world({ review: ONE_ASK, prs: [PR] });
        held.kept.value = { start: NOW, spent: 171, hold: NOW + 1_000, backoff: [] };
        yield* replies(held.d)(NOW);
        expect([held.kept.reads, held.kept.writes]).toEqual([1, 0]);
      }),
  );

  it.effect(
    "the one writer check of a review that no longer stands is the PR's, not the wake's",
    () =>
      Effect.gen(function* () {
        const w = world({
          review: ONE_ASK,
          prs: [PR, 8 as PrNumber],
          repliesOf: (pr) =>
            pr === PR ? [approval("bo"), approval("cy")] : [kept("dee", "approved", pr)],
          standing: [],
        });
        expect(yield* w.run).toEqual([
          { kind: "dropped", pr: PR, why: "no longer stands" },
          { kind: "nudged", pr: 8 },
        ]);
        expect(w.comments[0]).toMatch(/^@dee,/);
      }),
  );
});

describe("a question for the agent, in a thread", () => {
  /** A review that sent finding `s1` back, in its thread. */
  const SENT_BACK = record([judged("s1", { asked: false, sentBack: true })], "changes");
  const mentioning = (body: string, login = "bo") => [thread("s1", { reply: { login, body } })];
  const on = (o: Parameters<typeof world>[0]) =>
    world({ review: SENT_BACK, replies: [kept("bo")], agentAnswers: true, ...o });

  it.effect("is a writer's mention of the App in an open thread of a finding sent back", () =>
    Effect.gen(function* () {
      const w = on({ threads: mentioning("  @mergeloop it is capped upstream  ") });
      expect(yield* w.run).toEqual([{ kind: "asked", pr: PR, questions: 1 }]);
      expect(w.askedQuestions).toEqual(["s1 bo: @mergeloop it is capped upstream"]);
      // Held to the limits named in one place: three a finding, ten a review, fifty a day.
      expect(w.askedLimits).toEqual([{ perFinding: 3, perReview: 10, perDay: 50 }]);
      // At the time of the wake, as every other write of the step.
      expect(w.askedNow).toEqual([NOW]);
    }),
  );

  it.effect("is asked of a finding asked of a human too, in a review that asks", () =>
    Effect.gen(function* () {
      const w = world({
        review: ONE_ASK,
        replies: [kept("bo")],
        agentAnswers: true,
        threads: [thread("f1", { reply: { login: "bo", body: "@mergeloop which caller?" } })],
      });
      expect(yield* w.run).toEqual([{ kind: "asked", pr: PR, questions: 1 }]);
    }),
  );

  it.effect("with the agent not answering questions, reads nothing more than before", () =>
    Effect.gen(function* () {
      const off = on({ agentAnswers: false, threads: mentioning("@mergeloop why?") });
      expect(yield* off.run).toEqual([{ kind: "dropped", pr: PR, why: "asks no one" }]);
      expect(off.seen).toEqual(["replied 10", "replies 7"]);
      // A review that asks: its threads read as before, no question kept.
      const asks = world({
        review: ONE_ASK,
        replies: [kept("bo")],
        threads: [thread("f1", { reply: { login: "bo", body: "@mergeloop which caller?" } })],
      });
      expect(yield* asks.run).toEqual([{ kind: "unanswered", pr: PR }]);
      expect(asks.seen).not.toContain("askQuestion");
    }),
  );

  it.effect("reads no thread of a review that sends nothing back, or no longer asks", () =>
    Effect.gen(function* () {
      for (const review of [
        // A person asked for changes: nothing of the agent's is sent back.
        record([judged("a1")], "changes"),
        // Approved, whatever its findings still say.
        record([judged("s1", { asked: false, sentBack: true })], "approved"),
      ]) {
        const w = on({ review, threads: mentioning("@mergeloop why?") });
        expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "asks no one" }]);
        expect(w.seen).toEqual(["replied 10", "replies 7"]);
      }
    }),
  );

  it.effect("never answers a review that sent something back by its threads", () =>
    Effect.gen(function* () {
      // A person answered its ask with a change; its thread since resolved.
      const answered = {
        ...record([judged("a1"), judged("s1", { asked: false, sentBack: true })], "changes"),
        answers: new Map([["a1", { call: "change", note: "n" }]]),
      } as ReviewRecord;
      const w = on({ review: answered, threads: [thread("a1", { resolvedBy: "bo" })] });
      yield* w.run;
      expect(w.answers).toEqual([]);
    }),
  );

  it.effect("is no question about a finding neither asked nor sent back", () =>
    Effect.gen(function* () {
      const w = on({
        review: record(
          [
            judged("s1", { asked: false, sentBack: false }),
            judged("s2", { asked: false, sentBack: true }),
          ],
          "changes",
        ),
        threads: mentioning("@mergeloop why?"),
      });
      yield* w.run;
      expect(w.askedQuestions).toEqual([]);
    }),
  );

  it.effect("leaves the review's own reviews and the nudge to a review that waits on a human", () =>
    Effect.gen(function* () {
      const w = on({ replies: [kept("bo", "said"), kept("bo", "approved")] });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "no thread replied in" }]);
      expect(w.seen).not.toContain("nudgeReview");
      expect(w.answers).toEqual([]);
      expect(w.comments).toEqual([]);
    }),
  );

  for (const [label, login] of [
    ["is no one's, from someone who may not write", "carl"],
    ["is no one's, from MergeLoop or any App", ""],
  ] as const)
    it.effect(`${label}`, () =>
      Effect.gen(function* () {
        const w = on({ threads: mentioning("@mergeloop why?", login), writers: ["", "bo"] });
        expect(yield* w.run).toEqual([
          { kind: "dropped", pr: PR, why: "no question for the agent" },
        ]);
        expect(w.askedQuestions).toEqual([]);
      }),
    );

  it.effect("is a person's whatever marks of MergeLoop's its text quotes", () =>
    Effect.gen(function* () {
      const quoted = `> earlier\n> ${Review.REPLY_MARKS[0]}\n@mergeloop see above <!-- mergeloop-answer 3:q1 -->`;
      const w = on({ threads: mentioning(quoted) });
      expect(yield* w.run).toEqual([{ kind: "asked", pr: PR, questions: 1 }]);
    }),
  );

  for (const body of ["see `@mergeloop` here", "```\n@mergeloop\n```", "> @mergeloop asked before"])
    it.effect(`counts a mention inside code or a quote as any other: ${JSON.stringify(body)}`, () =>
      Effect.gen(function* () {
        const w = on({ threads: mentioning(body) });
        expect(yield* w.run).toEqual([{ kind: "asked", pr: PR, questions: 1 }]);
      }),
    );

  it.effect("is read as the thread is now: edited, its text now; deleted, none", () =>
    Effect.gen(function* () {
      const edited = on({ threads: mentioning("@mergeloop as edited") });
      yield* edited.run;
      expect(edited.askedQuestions).toEqual(["s1 bo: @mergeloop as edited"]);
      const deleted = on({ threads: [thread("s1")] });
      expect(yield* deleted.run).toEqual([
        { kind: "dropped", pr: PR, why: "no question for the agent" },
      ]);
      expect(deleted.askedQuestions).toEqual([]);
    }),
  );

  it.effect("calls the App by the name its replies say it, never another", () =>
    Effect.gen(function* () {
      const w = on({ threads: mentioning("@merge-loop why?") });
      expect(yield* w.run).toEqual([{ kind: "dropped", pr: PR, why: "no question for the agent" }]);
    }),
  );

  for (const [label, finding] of [
    ["withdrawn", { ...judged("s1", { asked: false, sentBack: true }), withdrawn: true }],
    [
      "settled",
      { ...judged("s1", { asked: false, sentBack: true }), outcome: Option.some("fixed") },
    ],
    ["without its thread", judged("s1", { asked: false, sentBack: true, threaded: false })],
  ] as const)
    it.effect(`is no question about a finding ${label}`, () =>
      Effect.gen(function* () {
        const w = on({
          review: record(
            [finding as Review.Judged, judged("s2", { asked: false, sentBack: true })],
            "changes",
          ),
          threads: mentioning("@mergeloop why?"),
        });
        expect(yield* w.run).toEqual([
          { kind: "dropped", pr: PR, why: "no question for the agent" },
        ]);
        expect(w.askedQuestions).toEqual([]);
      }),
    );

  it.effect("is no question in a resolved thread, nor about a finding a person answered", () =>
    Effect.gen(function* () {
      const resolved = on({
        threads: [thread("s1", { resolvedBy: "bo", reply: { login: "bo", body: "@mergeloop" } })],
      });
      yield* resolved.run;
      expect(resolved.askedQuestions).toEqual([]);
      const answered = on({
        review: { ...SENT_BACK, answers: new Map([["s1", { call: "fine" }]]) } as ReviewRecord,
        threads: mentioning("@mergeloop why?"),
      });
      yield* answered.run;
      expect(answered.askedQuestions).toEqual([]);
    }),
  );

  it.effect("keeps none for a review its threads settle as approved", () =>
    Effect.gen(function* () {
      const w = world({
        review: record([judged("f1"), judged("f2")]),
        replies: [kept("bo")],
        agentAnswers: true,
        threads: [thread("f1", { resolvedBy: "bo" }), thread("f2", { resolvedBy: "bo" })],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "approved" }]);
      expect(w.seen).not.toContain("askQuestion");
    }),
  );

  it.effect("asks about a finding sent back once its threads settle the review to changes", () =>
    Effect.gen(function* () {
      const w = world({
        review: record([judged("f1"), judged("s1", { asked: false, sentBack: true })]),
        replies: [kept("bo")],
        agentAnswers: true,
        threads: [
          thread("f1", { resolvedBy: "bo" }),
          thread("s1", { reply: { login: "bo", body: "@mergeloop is this capped upstream?" } }),
        ],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
      expect(w.askedQuestions).toEqual(["s1 bo: @mergeloop is this capped upstream?"]);
      // Settled first: the question is kept on the review as it now stands.
      expect(w.settledBefore).toEqual([1]);
    }),
  );

  it.effect("keeps none settling to changes with the agent not answering questions", () =>
    Effect.gen(function* () {
      const w = world({
        review: record([judged("f1"), judged("s1", { asked: false, sentBack: true })]),
        replies: [kept("bo")],
        threads: [
          thread("f1", { resolvedBy: "bo" }),
          thread("s1", { reply: { login: "bo", body: "@mergeloop why?" } }),
        ],
      });
      expect(yield* w.run).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
      expect(w.seen).not.toContain("askQuestion");
    }),
  );

  it.effect(
    "keeps none over a limit, a repeat or a review that takes none, warning of a limit alone",
    () =>
      Effect.gen(function* () {
        for (const asked of [
          { kind: "over", limit: "day" },
          { kind: "repeat" },
          { kind: "closed" },
        ]) {
          const logs: Array<string> = [];
          const logged = Logger.layer([
            Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
          ]);
          const w = on({ threads: mentioning("@mergeloop why?"), asked });
          expect(yield* w.run.pipe(Effect.provide(logged))).toEqual([
            { kind: "dropped", pr: PR, why: "no question for the agent" },
          ]);
          expect(w.seen).toContain("askQuestion");
          const warned = logs.filter((l) => l.includes("over its limit"));
          if (asked.kind !== "over") expect(warned).toEqual([]);
          else {
            expect(warned.length).toBe(1);
            for (const field of [
              "level=WARN",
              "repo=o/r",
              `pr=${PR}`,
              "review=3",
              "finding=s1",
              "limit=day",
            ])
              expect(warned[0]).toContain(field);
          }
        }
      }),
  );
});
