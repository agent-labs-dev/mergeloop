// The post of a concluded review, sent: what `readPost` read, settled by what it said. Superseded,
// the post is settled with a line on the PR's activity saying a newer head's review took its
// place; moved or missing, nothing is sent or settled; ready, the plan's steps are sent in order,
// the threads read again and the findings that have one marked threaded, and the post settled.
//
// Once: every write carries the end's mark, and a replay reads what went out before it plans. The
// end is checked again just before the first write: an author's retry may land during the reads.
//
// Failures: GitHub failing leaves the post owed, for the next pass. A rate limit, or the calls'
// budget spent, does too, saying when it lifts. GitHub's not-found that names this very PR gives
// the post up, as does the review GitHub refuses (422) after its fallbacks: settled, with a line.
// A part that can never succeed is skipped, the same way on every replay, since a replay meets
// the same answer: a thread or comment gone, a reply GitHub refuses, a reviewer it refuses. No
// state is stored for them.
//
// Unlike the Rust, on purpose: the PR's author is never asked for a review (GitHub refuses it), and
// whom it asks goes `REVIEWERS_PER_REQUEST` a request, one refused asked alone so the rest still are.
import { GitHubNotFound, isRefused, type ThreadComment, type Verdict } from "@mergeloop/github";
import type { EndSaid, PostDue, ReviewRecord, ReviewStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { limitOf } from "./Conclusion.ts";
import { held } from "./Decide.ts";
import { opening, type PostStep, planPost, threadedAmong } from "./Post.ts";
import { ENDED, type PostReads, readPost } from "./Posting.ts";
import { said } from "./Worker.ts";

/** The most logins and teams asked in one request for reviewers. */
export const REVIEWERS_PER_REQUEST = 15;

export interface PostSends extends PostReads {
  readonly store: Pick<ReviewStore["Service"], "review" | "reviewAtHead" | "markThreaded">;
  readonly reviewLines: (
    pr: ReviewRecord["number"],
    head: string,
    verdict: Verdict,
    body: string,
    comments: ReadonlyArray<ThreadComment>,
  ) => Effect.Effect<"lines" | "body", unknown>;
  readonly reply: (
    pr: ReviewRecord["number"],
    commentId: number,
    body: string,
  ) => Effect.Effect<void, unknown>;
  readonly resolve: (thread: string, resolved: boolean) => Effect.Effect<void, unknown>;
  readonly request: (
    pr: ReviewRecord["number"],
    asked: ReadonlyArray<string>,
  ) => Effect.Effect<void, unknown>;
  readonly dismiss: (
    pr: ReviewRecord["number"],
    message: string,
  ) => Effect.Effect<unknown, unknown>;
  /** The post owed for review `id`'s end `end` settled and, in the same commit, `said` recorded. */
  readonly settle: (
    id: number,
    end: number,
    now: number,
    said: EndSaid | undefined,
  ) => Effect.Effect<boolean, unknown>;
}

/** What a post owed came to. */
export type Sent =
  /** Sent and settled; the steps that can never succeed, skipped. */
  | { readonly kind: "posted"; readonly review: number; readonly skipped: ReadonlyArray<string> }
  /** No longer the PR's newest: settled, nothing sent. */
  | { readonly kind: "superseded"; readonly review: number }
  /** The PR gone, or its review refused: settled, saying so. */
  | { readonly kind: "given up"; readonly review: number; readonly why: string }
  /** Not owed for this end now (an author's retry), or its review gone: nothing sent or settled. */
  | { readonly kind: "not owed"; readonly review: number }
  /** GitHub failed: owed still, for the next pass. */
  | { readonly kind: "left owed"; readonly review: number; readonly why: string }
  /** GitHub's rate limit, or the calls' budget spent: owed still; when it lifts, where GitHub said. */
  | { readonly kind: "limited"; readonly review: number; readonly until: Option.Option<number> };

/**
 * The key of the line an end of review `review` says on the PR's activity, written in the end's
 * own commit (`concludeSaying`, `finishReviewSaying`) and by nothing else: where a post owed for
 * that end reads how long it has been owed (`PostPass.owedSince`).
 */
export const endKey = (review: number, end: number) => `review:${review}:end:${end}`;

/** The key of a post's line on the PR's activity: its own prefix, the review, the end. */
export const postKey = (review: number, end: number) => `review-post:${review}:end:${end}`;

/** A step that can never succeed, by GitHub's answer: a thread or comment gone, or refused. */
const never = (s: PostStep, e: unknown) =>
  (s.kind === "reopen" || s.kind === "resolve" || s.kind === "reply" || s.kind === "clear") &&
  ((e instanceof GitHubNotFound && e.pr === undefined) || isRefused(e));

/** What a step is, for the log and `skipped`. */
const named = (s: PostStep) =>
  s.kind === "reopen" || s.kind === "resolve"
    ? `${s.kind} ${s.thread}`
    : s.kind === "reply" || s.kind === "clear"
      ? `${s.kind} ${s.commentId}`
      : s.kind;

export const sending = (deps: PostSends) => {
  const settle = (r: ReviewRecord, end: number, now: number, line?: readonly [string, string]) =>
    deps.settle(
      r.id,
      end,
      now,
      line === undefined
        ? undefined
        : { pr: r.number, kind: line[0], message: line[1], key: postKey(r.id, end) },
    );

  const short = (r: ReviewRecord) => r.headSha.slice(0, 7);

  /** Given up for `why`: settled, saying so. */
  const giveUp = (r: ReviewRecord, end: number, now: number, why: string) =>
    Effect.as(
      settle(r, end, now, [
        "review-post-given-up",
        `the review of \`${short(r)}\` was not posted: ${why}`,
      ]),
      { kind: "given up", review: r.id, why } as const,
    );

  /** What GitHub's failure `e` comes to for the post of `r`'s end `end`. */
  const failed = (r: ReviewRecord, end: number, e: unknown, now: number) => {
    const limit = limitOf(e);
    if (Option.isSome(limit))
      return Effect.succeed<Sent>({ kind: "limited", review: r.id, until: limit.value });
    if (e instanceof GitHubNotFound && e.pr === r.number)
      return giveUp(r, end, now, "the PR is gone");
    return Effect.succeed<Sent>({ kind: "left owed", review: r.id, why: said(e) });
  };

  /** Asks `asked` for their review, less the PR's author; the ones GitHub refuses, skipped. */
  const ask = (r: ReviewRecord, asked: ReadonlyArray<string>, author: Option.Option<string>) =>
    Effect.gen(function* () {
      const by = Option.map(author, (a) => a.toLowerCase());
      const who = asked.filter((l) => l.includes("/") || !Option.contains(by, l.toLowerCase()));
      const refused: Array<string> = [];
      for (let at = 0; at < who.length; at += REVIEWERS_PER_REQUEST) {
        const some = who.slice(at, at + REVIEWERS_PER_REQUEST);
        const all = yield* Effect.result(deps.request(r.number, some));
        if (all._tag === "Success") continue;
        if (!isRefused(all.failure)) return yield* Effect.fail(all.failure);
        // One refused: each alone, so the others are still asked.
        for (const l of some) {
          const one = some.length === 1 ? all : yield* Effect.result(deps.request(r.number, [l]));
          if (one._tag === "Failure" && !isRefused(one.failure))
            return yield* Effect.fail(one.failure);
          if (one._tag === "Failure") {
            yield* Effect.logWarning("a step of a review's post is skipped").pipe(
              Effect.annotateLogs({ review: r.id, step: `request ${l}`, why: said(one.failure) }),
            );
            refused.push(l);
          }
        }
      }
      return refused;
    });

  /** Sends step `s` of the post of `r`: whether it went as lines, for a review; whom GitHub refused. */
  const send = (r: ReviewRecord, s: PostStep, author: Option.Option<string>) => {
    switch (s.kind) {
      case "reopen":
        return Effect.as(deps.resolve(s.thread, false), []);
      case "resolve":
        return Effect.as(deps.resolve(s.thread, true), []);
      case "reply":
      case "clear":
        return Effect.as(deps.reply(r.number, s.commentId, s.body), []);
      case "review":
        return Effect.map(
          deps.reviewLines(r.number, s.head, s.verdict, s.body, s.comments),
          (went) => (went === "lines" ? ["lines"] : []),
        );
      case "dismiss":
        return Effect.as(deps.dismiss(r.number, s.message), []);
      case "request":
        return Effect.map(ask(r, s.asked, author), (refused) => refused.map((l) => `request ${l}`));
    }
  };

  /** Sends post `due`, as `readPost` reads it, and settles it. */
  const sendPost = (due: PostDue, now: number): Effect.Effect<Sent, unknown> =>
    Effect.gen(function* () {
      const read = yield* Effect.result(readPost(deps)(due));
      if (read._tag === "Failure") {
        const r = yield* deps.store.review(due.review);
        if (Option.isNone(r)) return yield* Effect.fail(read.failure);
        return yield* failed(r.value, due.end, read.failure, now);
      }
      const got = read.success;
      if (got.kind === "missing") return { kind: "not owed", review: due.review } as const;
      if (got.kind === "moved") return { kind: "not owed", review: got.review.id } as const;
      if (got.kind === "superseded") {
        const r = got.review;
        yield* settle(r, due.end, now, [
          "review-post-superseded",
          `the review of \`${short(r)}\` was not posted: a newer head's review took its place`,
        ]);
        return { kind: "superseded", review: r.id } as const;
      }
      // An author's retry may have landed during the reads, or a person's answer: what is sent is
      // the review as it is now.
      const still = yield* deps.store.review(got.review.id);
      if (Option.isNone(still) || still.value.ends !== due.end || !ENDED.has(still.value.status))
        return { kind: "not owed", review: got.review.id } as const;
      const r = still.value;
      const input = { ...got.input, review: r };
      const steps = planPost(input);
      // Posted already, on an earlier pass whose answer was lost: where its comments went is read
      // from what GitHub shows. Where that cannot be told, nothing is settled.
      if (Option.contains(got.placed, "unknown"))
        return {
          kind: "left owed",
          review: r.id,
          why: "where the posted review's comments went cannot be told",
        } as const;
      const skipped: Array<string> = [];
      let lines = Option.contains(got.placed, "lines");
      for (const s of steps) {
        const out = yield* Effect.result(send(r, s, got.author));
        if (out._tag === "Success") {
          if (s.kind !== "review") skipped.push(...out.success);
          else if (out.success.length > 0) {
            lines = true;
            // Its threads are on GitHub now: marked before anything else can fail, so a read of
            // them lagging on a later pass leaves none unmarked.
            const opened = opening(input);
            if (opened.length > 0) yield* deps.store.markThreaded(r.id, opened, now);
          }
          continue;
        }
        const e = out.failure;
        if (Option.isSome(limitOf(e)) || (e instanceof GitHubNotFound && e.pr === r.number))
          return yield* failed(r, due.end, e, now);
        if (s.kind === "review" && isRefused(e))
          return yield* giveUp(r, due.end, now, "GitHub refused the review");
        // As the Rust: a dismissal that fails is said, and the post goes on.
        if (s.kind === "dismiss" || never(s, e)) {
          yield* Effect.logWarning("a step of a review's post is skipped").pipe(
            Effect.annotateLogs({ review: r.id, step: named(s), why: said(e) }),
          );
          skipped.push(named(s));
          continue;
        }
        return yield* failed(r, due.end, e, now);
      }
      // The threads it opened, read again; and, where GitHub took them on their lines, the ones
      // its review opened, which a lagging read may not show yet.
      const after = yield* Effect.result(deps.threads(r.number));
      if (after._tag === "Failure") return yield* failed(r, due.end, after.failure, now);
      const threaded = new Set([
        ...threadedAmong(held(r.findings), after.success),
        ...(lines ? opening(input) : []),
      ]);
      if (threaded.size > 0) yield* deps.store.markThreaded(r.id, [...threaded], now);
      yield* settle(r, due.end, now);
      return { kind: "posted", review: r.id, skipped } as const;
    });

  /** Post `due` given up, owed past `POST_OWED_MS`: settled, saying so. Whether it was owed. */
  const abandon = (due: PostDue, now: number) =>
    Effect.flatMap(deps.store.review(due.review), (r) =>
      Option.isNone(r)
        ? Effect.succeed<Sent>({ kind: "not owed", review: due.review })
        : giveUp(r.value, due.end, now, `not sent for ${POST_OWED_MS / 3_600_000} hours`),
    );

  return { sendPost, abandon };
};

/** How long a post may stay owed before it is given up. */
export const POST_OWED_MS = 24 * 60 * 60 * 1000;
/** The first wait between tries of a post owed: each later one twice the one before. */
export const POST_RETRY_MS = 60 * 1000;

/**
 * Whether a post owed since `since` is tried at `now`: always in its first `POST_RETRY_MS`; then
 * in the `POST_RETRY_MS` after each of `since` plus `POST_RETRY_MS` times 2, 4, 8 …; given up
 * once owed `POST_OWED_MS`. Else when its next try is due.
 */
export const postTry = (
  since: number,
  now: number,
):
  | { readonly kind: "try" }
  | { readonly kind: "wait"; readonly until: number }
  | { readonly kind: "give up" } => {
  const owed = now - since;
  if (owed >= POST_OWED_MS) return { kind: "give up" };
  // Its first minute, or an end's time ahead of this clock's.
  if (owed < POST_RETRY_MS) return { kind: "try" };
  const slot = POST_RETRY_MS * 2 ** Math.floor(Math.log2(owed / POST_RETRY_MS));
  if (owed < slot + POST_RETRY_MS) return { kind: "try" };
  return { kind: "wait", until: since + 2 * slot };
};

/** What a post owed came to in a pass. */
export type PostOutcome =
  | Sent
  /** Backed off: not tried this pass; its next try. */
  | { readonly kind: "waiting"; readonly review: number; readonly until: number }
  /** The store failed while it was sent: owed still. */
  | { readonly kind: "failed"; readonly review: number; readonly why: string };

export interface PostPass {
  readonly postsDue: Effect.Effect<ReadonlyArray<PostDue>, unknown>;
  /** Since when post `due` is owed: when its end's line was recorded, by `endKey`. */
  readonly owedSince: (due: PostDue) => Effect.Effect<Option.Option<number>, unknown>;
}

/**
 * Every post owed, the one owed longest first, each sent, backed off or given up as `postTry`
 * says; one whose time owed is unknown is sent each pass. One that fails leaves the others to go
 * on; a rate limit, or the calls' budget spent, stops them.
 */
export const sendDue =
  (p: PostPass, s: ReturnType<typeof sending>) =>
  (now: number): Effect.Effect<ReadonlyArray<PostOutcome>, unknown> =>
    Effect.gen(function* () {
      const owed = yield* Effect.forEach(yield* p.postsDue, (due) =>
        Effect.map(p.owedSince(due), (since) => ({ due, since })),
      );
      const ordered = [...owed].sort(
        (a, b) =>
          Option.getOrElse(a.since, () => now) - Option.getOrElse(b.since, () => now) ||
          a.due.review - b.due.review,
      );
      const out: Array<PostOutcome> = [];
      for (const { due, since } of ordered) {
        const when = Option.match(since, {
          onNone: () => ({ kind: "try" }) as const,
          onSome: (t) => postTry(t, now),
        });
        if (when.kind === "wait") {
          out.push({ kind: "waiting", review: due.review, until: when.until });
          continue;
        }
        const one = yield* Effect.result(
          when.kind === "give up" ? s.abandon(due, now) : s.sendPost(due, now),
        );
        if (one._tag === "Failure") {
          const why = said(one.failure);
          yield* Effect.logWarning("a review's post could not be sent: it stays owed").pipe(
            Effect.annotateLogs({ review: due.review, end: due.end, why }),
          );
          out.push({ kind: "failed", review: due.review, why });
          continue;
        }
        out.push(one.success);
        if (one.success.kind === "left owed")
          yield* Effect.logWarning("a review's post is left owed").pipe(
            Effect.annotateLogs({ review: due.review, end: due.end, why: one.success.why }),
          );
        if (one.success.kind === "limited") break;
      }
      return out;
    });
