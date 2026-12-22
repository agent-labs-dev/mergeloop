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
import {
  GitHubNotFound,
  isGitHubError,
  isRefused,
  type ThreadComment,
  type Verdict,
} from "@mergeloop/github";
import {
  type EndSaid,
  MAX_POST_ROUNDS,
  type PostDue,
  type PostEnded,
  type ReviewRecord,
  type ReviewStore,
} from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { limitOf } from "./Conclusion.ts";
import { asPosted, held } from "./Decide.ts";
import { postKey } from "./Keys.ts";
import { opening, type PostStep, planPost, threadedAmong } from "./Post.ts";
import { ENDED, type PostReads, readPost } from "./Posting.ts";
import { type Limit, requestsSoFar, said, spared } from "./Worker.ts";

/** The most logins and teams asked in one request for reviewers. */
export const REVIEWERS_PER_REQUEST = 15;

/**
 * The most a post asks for a review: GitHub takes at most fifteen requested reviewers on a PR,
 * and refuses each one past them. So a post's asks are one request, and one more for each where
 * GitHub refuses that one: sixteen at most, whatever the code owners name.
 */
export const REVIEWERS_PER_POST = 15;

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
    ended?: PostEnded,
  ) => Effect.Effect<boolean, unknown>;
}

/** What a post owed came to. */
export type Sent =
  /** Sent and settled; the steps that can never succeed, skipped. */
  | { readonly kind: "posted"; readonly review: number; readonly skipped: ReadonlyArray<string> }
  /** No longer the PR's newest: settled, nothing sent. */
  | { readonly kind: "superseded"; readonly review: number }
  /** Its PR no longer in the queue: settled, nothing sent. */
  | { readonly kind: "dropped"; readonly review: number }
  /**
   * The PR gone, its review refused, or owed past its bound: settled, saying so. `limited`: given
   * up on a limit that still holds, for the pass to stop on.
   */
  | {
      readonly kind: "given up";
      readonly review: number;
      readonly why: string;
      readonly limited?: Option.Option<number>;
    }
  /**
   * Not owed for this end now (an author's retry, or another writer settled it), or its review
   * gone: nothing sent or settled. `limited`: found so where it was to be given up on a limit that
   * still holds, for the pass to stop on.
   */
  | { readonly kind: "not owed"; readonly review: number; readonly limited?: Option.Option<number> }
  /**
   * GitHub failed: owed still, for the next pass. `onGitHub`: this try knows its review is on
   * GitHub (it posted it, or found it posted).
   */
  | {
      readonly kind: "left owed";
      readonly review: number;
      readonly why: string;
      readonly onGitHub: boolean;
    }
  /**
   * GitHub's rate limit, or MergeLoop's own request budget for one wake spent (`by`): owed still;
   * when it lifts, where GitHub said. `onGitHub`: this try knew its review is on GitHub.
   */
  | {
      readonly kind: "limited";
      readonly review: number;
      readonly by: Limit["by"];
      readonly until: Option.Option<number>;
      readonly onGitHub?: boolean;
    };

/** What giving a post up came to: given up, or not owed by the time the store was asked. */
type GivenUp = Extract<Sent, { readonly kind: "given up" | "not owed" }>;

/** The PR as a post's asks read it: its author, those it already asks, and who reviewed this head. */
interface Asking {
  readonly author: Option.Option<string>;
  readonly requested: ReadonlyArray<string>;
  /** Those who reviewed this head (`reviewedHead`): none read, none. */
  readonly reviewed?: ReadonlyArray<string>;
}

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

/** A post owed, as its settling names it: its end, and its round. */
type Owed = Pick<PostDue, "end" | "round">;

export const sending = (deps: PostSends) => {
  /**
   * The post owed settled, its line under its end's and round's key, and, where it did not go out,
   * how it ended (`ended`), for the gate to read.
   */
  const settle = (
    r: ReviewRecord,
    owed: Owed,
    now: number,
    line?: readonly [string, string],
    ended?: PostEnded,
  ) =>
    deps.settle(
      r.id,
      owed.end,
      now,
      line === undefined
        ? undefined
        : {
            pr: r.number,
            kind: line[0],
            message: line[1],
            key: postKey(r.id, owed.end, owed.round ?? 0),
          },
      ended,
    );

  const short = (r: ReviewRecord) => r.headSha.slice(0, 7);

  /**
   * What the line of a post settled unfinished says, for `why`: where its review is known to be on
   * GitHub, that what followed it was not finished; else that the post was not finished, claiming
   * nothing about what was posted. The one builder of every such line.
   */
  const unfinished = (r: ReviewRecord, onGitHub: boolean, why: string) =>
    onGitHub
      ? `the review of \`${short(r)}\` was posted; what followed it was not finished (${why})`
      : `the post of the review of \`${short(r)}\` was not finished (${why})`;

  /**
   * Given up for `why`, `onGitHub` where its review is known on GitHub: settled, saying so, and
   * kept as given up, whatever its tries reached, for its author's retry to owe it again: a post
   * owed again finishes from what GitHub shows, and writes nothing twice.
   */
  const giveUp = (r: ReviewRecord, owed: Owed, now: number, why: string, onGitHub: boolean) =>
    Effect.map(
      settle(r, owed, now, ["review-post-given-up", unfinished(r, onGitHub, why)], "given_up"),
      // As the store took it: one it no longer owed is not given up.
      (took): GivenUp =>
        took ? { kind: "given up", review: r.id, why } : { kind: "not owed", review: r.id },
    );

  /**
   * What GitHub's failure `e` comes to for the post of `r`'s end `end`, `onGitHub` where this try
   * knows its review is on GitHub.
   */
  const failed = (r: ReviewRecord, owed: Owed, e: unknown, now: number, onGitHub: boolean) => {
    const limit = limitOf(e);
    if (Option.isSome(limit))
      return Effect.succeed<Sent>({
        kind: "limited",
        review: r.id,
        by: limit.value.by,
        until: limit.value.until,
        onGitHub,
      });
    if (e instanceof GitHubNotFound && e.pr === r.number)
      return giveUp(r, owed, now, "the PR is gone", onGitHub);
    return Effect.succeed<Sent>({ kind: "left owed", review: r.id, why: said(e), onGitHub });
  };

  /**
   * Asks `asked` for their review, less the PR's author, those it already asks and those who
   * reviewed this head (GitHub no longer shows them as asked: asked, they are pinged again), as
   * many as `REVIEWERS_PER_POST` leaves beside those; the ones GitHub refuses, and the ones left
   * out as reviewed, named as skipped; and how many were not asked.
   */
  const ask = (r: ReviewRecord, asked: ReadonlyArray<string>, pull: Asking) =>
    Effect.gen(function* () {
      const by = Option.map(pull.author, (a) => a.toLowerCase());
      const already = new Set(pull.requested.map((l) => l.toLowerCase()));
      const reviewed = new Set((pull.reviewed ?? []).map((l) => l.toLowerCase()));
      const asking = asked.filter(
        (l) =>
          l.includes("/") ||
          (!Option.contains(by, l.toLowerCase()) && !already.has(l.toLowerCase())),
      );
      const left = asking.filter((l) => !reviewed.has(l.toLowerCase()));
      const seen = asking
        .filter((l) => reviewed.has(l.toLowerCase()))
        .map((l) => `${l}: reviewed this head`);
      // GitHub counts those it asks already among its fifteen.
      const who = left.slice(0, Math.max(0, REVIEWERS_PER_POST - already.size));
      const refused: Array<string> = [...seen];
      if (left.length > who.length)
        yield* Effect.logWarning("a review's post asks fewer reviewers than its review named").pipe(
          Effect.annotateLogs({ review: r.id, notAsked: left.length - who.length }),
        );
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
      return left.length > who.length
        ? [...refused, `${left.length - who.length} more not asked`]
        : refused;
    });

  /** Sends step `s` of the post of `r`: whether it went as lines, for a review; whom GitHub refused. */
  const send = (r: ReviewRecord, s: PostStep, pull: Asking) => {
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
        return Effect.map(ask(r, s.asked, pull), (refused) => refused.map((l) => `request ${l}`));
    }
  };

  /** Sends post `due`, as `readPost` reads it, and settles it. */
  const sendPost = (due: PostDue, now: number): Effect.Effect<Sent, unknown> =>
    Effect.gen(function* () {
      const read = yield* Effect.result(readPost(deps)(due));
      if (read._tag === "Failure") {
        // The store failing is no answer of GitHub's: the pass says it failed.
        if (!isGitHubError(read.failure)) return yield* Effect.fail(read.failure);
        // A limit is told before any read of the store, so the store failing cannot hide it.
        const limit = limitOf(read.failure);
        if (Option.isSome(limit))
          return {
            kind: "limited",
            review: due.review,
            by: limit.value.by,
            until: limit.value.until,
            onGitHub: false,
          } as const;
        const r = yield* deps.store.review(due.review);
        if (Option.isNone(r)) return yield* Effect.fail(read.failure);
        return yield* failed(r.value, due, read.failure, now, false);
      }
      const got = read.success;
      if (got.kind === "missing") return { kind: "not owed", review: due.review } as const;
      if (got.kind === "moved") return { kind: "not owed", review: got.review.id } as const;
      if (got.kind === "left") {
        const r = got.review;
        // Nothing is posted to a PR no longer in the queue, or merging into another branch than
        // its review was made for: the post settled, said once, its review left as it concluded,
        // and the post owed again once the PR is back on this head and branch; at its last round,
        // given up.
        const why = got.retargeted
          ? "its PR merges into another branch than its review was made for"
          : "its PR is no longer in the queue";
        const took = yield* settle(
          r,
          due,
          now,
          ["review-post-dropped", unfinished(r, false, why)],
          (due.round ?? 0) >= MAX_POST_ROUNDS ? "given_up" : "dropped",
        );
        return took
          ? ({ kind: "dropped", review: r.id } as const)
          : ({ kind: "not owed", review: r.id } as const);
      }
      if (got.kind === "superseded") {
        const r = got.review;
        // Decided before any read of what was posted: nothing is known posted.
        const took = yield* settle(r, due, now, [
          "review-post-superseded",
          unfinished(r, false, "a newer head's review took its place"),
        ]);
        return took
          ? ({ kind: "superseded", review: r.id } as const)
          : ({ kind: "not owed", review: r.id } as const);
      }
      // An author's retry may have landed during the reads, or a person's answer: what is sent is
      // the review as it is now.
      const still = yield* deps.store.review(got.review.id);
      if (Option.isNone(still) || still.value.ends !== due.end || !ENDED.has(still.value.status))
        return { kind: "not owed", review: got.review.id } as const;
      const r = still.value;
      const input = { ...got.input, review: r };
      const steps = planPost(input);
      // Posted already, on an earlier pass whose answer was lost: what its review opened is read
      // off its body. Where that cannot be told, or its body not read yet, nothing is settled.
      const placed = Option.getOrUndefined(got.placed);
      const listed =
        placed?.kind === "lines" && Option.isSome(placed.opened)
          ? placed.opened.value.map((p) => r.findings[p]?.finding.id)
          : [];
      if (placed?.kind === "unknown" || listed.some((id) => id === undefined))
        return {
          kind: "left owed",
          review: r.id,
          why: "where the posted review's comments went cannot be told",
          onGitHub: false,
        } as const;
      if (placed?.kind === "behind")
        return {
          kind: "left owed",
          review: r.id,
          why: "the posted review cannot be read yet",
          onGitHub: true,
        } as const;
      // What it opened: as its body lists it; for one posted before its body did, as the plan
      // would open it now.
      let opened: ReadonlyArray<string> =
        placed?.kind !== "lines"
          ? []
          : Option.isSome(placed.opened)
            ? (listed as ReadonlyArray<string>)
            : opening(input);
      const skipped: Array<string> = [];
      // A finding whose earlier thread GitHub would not open again has no thread of this review.
      const unopened = new Set<string>();
      let onGitHub = placed !== undefined;
      for (const s of steps) {
        // No reply goes into a thread not opened again: it stays no thread of this review's, and
        // a replay plans its reopening again.
        if (s.kind === "reply" && unopened.has(s.finding)) {
          skipped.push(named(s));
          continue;
        }
        const out = yield* Effect.result(send(r, s, got));
        if (out._tag === "Success") {
          if (s.kind !== "review") {
            skipped.push(...out.success);
            continue;
          }
          onGitHub = true;
          if (out.success.length > 0) {
            // Its threads are on GitHub now: marked before anything else can fail, so a read of
            // them lagging on a later pass leaves none unmarked.
            opened = opening(input);
            if (opened.length > 0) yield* deps.store.markThreaded(r.id, opened, now);
          }
          continue;
        }
        const e = out.failure;
        if (Option.isSome(limitOf(e)) || (e instanceof GitHubNotFound && e.pr === r.number))
          return yield* failed(r, due, e, now, onGitHub);
        if (s.kind === "review" && isRefused(e))
          return yield* giveUp(r, due, now, "GitHub refused the review", onGitHub);
        // As the Rust: a dismissal that fails is said, and the post goes on.
        if (s.kind === "dismiss" || never(s, e)) {
          yield* Effect.logWarning("a step of a review's post is skipped").pipe(
            Effect.annotateLogs({ review: r.id, step: named(s), why: said(e) }),
          );
          skipped.push(named(s));
          if (s.kind === "reopen") unopened.add(s.finding);
          continue;
        }
        return yield* failed(r, due, e, now, onGitHub);
      }
      // The threads it opened, read again; and, where GitHub took them on their lines, the ones
      // its review opened, which a lagging read may not show yet.
      const after = yield* Effect.result(deps.threads(r.number));
      if (after._tag === "Failure") return yield* failed(r, due, after.failure, now, onGitHub);
      const threaded = new Set(
        [...threadedAmong(held(asPosted(r).findings), after.success), ...opened].filter(
          (id) => !unopened.has(id),
        ),
      );
      if (threaded.size > 0) yield* deps.store.markThreaded(r.id, [...threaded], now);
      yield* settle(r, due, now);
      return { kind: "posted", review: r.id, skipped } as const;
    });

  /**
   * Post `due` given up, owed past `POST_OWED_MS` and its last try left owed or held by limits
   * (`why`): settled, saying so (`onGitHub`: that try knew its review is on GitHub), where its
   * review still has that end and the store takes it; else not owed.
   */
  const abandon = (
    due: Pick<PostDue, "review" | "end" | "round">,
    now: number,
    onGitHub: boolean,
    why = `${POST_OWED_MS / 3_600_000} hours passed`,
  ) =>
    Effect.flatMap(deps.store.review(due.review), (r) => {
      return Option.isNone(r) || r.value.ends !== due.end
        ? Effect.succeed<GivenUp>({ kind: "not owed", review: due.review })
        : giveUp(r.value, due, now, why, onGitHub);
    });

  return { sendPost, abandon };
};

/**
 * How long a post may stay owed: past it, its next try is its last, and one never tried is given
 * up without a request. Unlike the Rust, on purpose: the Rust posts in the task that concludes,
 * and a post that fails is only logged; here a post GitHub failed is kept owed and tried again for
 * up to this long.
 */
export const POST_OWED_MS = 24 * 60 * 60 * 1000;

/** Why a post owed past `POST_OWED_MS` and never tried, no try of it ever begun, was given up. */
export const OWED_PAST_BOUND = `it was owed past ${POST_OWED_MS / 3_600_000} hours, never tried`;

/** Why a post held by MergeLoop's own request budget for one wake past `POST_OWED_MS` was given up. */
export const BUDGET_HELD_POST = `MergeLoop's own request budget for one wake held it for ${POST_OWED_MS / 3_600_000} hours`;

/** Why a post held by GitHub's limits past `POST_OWED_MS` was given up. */
export const LIMITS_HELD_POST = `GitHub's rate limits held it for ${POST_OWED_MS / 3_600_000} hours`;
/** The least wait between two tries of a post owed. */
export const POST_RETRY_MS = 60 * 1000;

/**
 * The earliest a post owed since `since`, last tried and left owed at `tried`, is next tried.
 * Tried before its bound (`since` plus `POST_OWED_MS`): after as long as it had been owed at that
 * try, never less than `POST_RETRY_MS` (owed a minute at its try: a minute on; owed forty: forty
 * on), but never later than the bound, which the minute gives way to: tried 30 seconds before it,
 * next at it. Tried at or past it (a last try the store failed on, or whose give-up the store
 * refused): `POST_RETRY_MS` on. One never tried is due at once. A pass before it does not try it;
 * one after it does, and one where the try was not kept tries it again at once.
 */
export const nextTry = (since: number, tried: number): number =>
  tried < since + POST_OWED_MS
    ? Math.min(tried + Math.max(POST_RETRY_MS, tried - since), since + POST_OWED_MS)
    : tried + POST_RETRY_MS;

/** What a post owed came to in a pass: settled, or when it is next due. */
export type PostOutcome =
  | Exclude<Sent, { readonly kind: "left owed" }>
  /** Tried and left owed: the earliest a later pass should try it (`nextTry`). */
  | {
      readonly kind: "left owed";
      readonly review: number;
      readonly why: string;
      readonly onGitHub: boolean;
      readonly next: number;
    }
  /** Not yet due: not tried this pass; its next try. */
  | { readonly kind: "waiting"; readonly review: number; readonly until: number }
  /**
   * The store failed while it was sent, while its try was kept, or while it was given up: owed
   * still; the earliest a later pass should try it, where its try was kept, else it is due again
   * at once.
   */
  | {
      readonly kind: "failed";
      readonly review: number;
      readonly why: string;
      readonly next: number;
    };

export interface PostPass {
  readonly postsDue: Effect.Effect<ReadonlyArray<PostDue>, unknown>;
  /** Since when post `due` is owed: when its end's line was recorded, by `endKey`. */
  readonly owedSince: (due: PostDue) => Effect.Effect<Option.Option<number>, unknown>;
  /** Post `due` tried at `now` and left owed (`postTried`): what its next try is reckoned from. */
  readonly tried: (due: PostDue, now: number) => Effect.Effect<boolean, unknown>;
  /** A try of post `due` begun (`postBegun`): marked before anything of it is sent. */
  readonly begun: (due: PostDue) => Effect.Effect<boolean, unknown>;
}

/**
 * Every post owed: those with a known time owed first, the one owed longest first, then those
 * with none, by review; each tried where `nextTry` says it is due, else answered waiting. One
 * with no time owed is tried as owed since now, and said. A try that leaves a post owed is
 * recorded, and said; one past the post's bound was its last, and it is given up. One that fails
 * leaves the others to go on; a rate limit, or the calls' budget spent, stops them.
 */
export const sendDue =
  (p: PostPass, s: ReturnType<typeof sending>) =>
  (now: number): Effect.Effect<ReadonlyArray<PostOutcome>, unknown> =>
    Effect.gen(function* () {
      const listed = yield* Effect.forEach(yield* p.postsDue, (due) =>
        Effect.map(p.owedSince(due), (since) => ({ due, since })),
      );
      const known = listed
        .flatMap((l) => (Option.isSome(l.since) ? [{ due: l.due, since: l.since.value }] : []))
        .sort((a, b) => a.since - b.since || a.due.review - b.due.review);
      const unknown = listed
        .filter((l) => Option.isNone(l.since))
        .sort((a, b) => a.due.review - b.due.review)
        .map((l) => ({ due: l.due, since: undefined }));
      const out: Array<PostOutcome> = [];
      for (const { due, since } of [...known, ...unknown]) {
        const owedFrom = since ?? now;
        const until = due.triedAt === undefined ? now : nextTry(owedFrom, due.triedAt);
        if (now < until) {
          out.push({ kind: "waiting", review: due.review, until });
          continue;
        }
        if (since === undefined)
          yield* Effect.logWarning(
            "a post owed has no line of its end: it is tried as owed since now",
          ).pipe(Effect.annotateLogs({ review: due.review, end: due.end }));
        // A try begun before, however it ended (one tried before this mark was kept counts), goes
        // on as its try left it. None ever begun: past its bound, given up without a request; at
        // the bound, its one try is made.
        const begun = due.begun === true || due.triedAt !== undefined;
        if (!begun && now - owedFrom > POST_OWED_MS) {
          const gave = yield* Effect.result(s.abandon(due, now, false, OWED_PAST_BOUND));
          if (gave._tag === "Success") out.push(gave.success);
          else {
            yield* Effect.logWarning("a review's post could not be given up: it stays owed").pipe(
              Effect.annotateLogs({ review: due.review, end: due.end, why: said(gave.failure) }),
            );
            out.push({
              kind: "failed",
              review: due.review,
              why: said(gave.failure),
              next: now + POST_RETRY_MS,
            });
          }
          continue;
        }
        if (!begun) {
          // Marked before anything is sent: a mark the store fails to keep sends nothing, the post
          // owed still and tried a minute on; one it answers not kept, another pass settled.
          const marked = yield* Effect.result(p.begun(due));
          if (marked._tag === "Failure") {
            yield* Effect.logWarning(
              "a review's post's try could not be begun: it stays owed",
            ).pipe(
              Effect.annotateLogs({ review: due.review, end: due.end, why: said(marked.failure) }),
            );
            out.push({
              kind: "failed",
              review: due.review,
              why: said(marked.failure),
              next: now + POST_RETRY_MS,
            });
            continue;
          }
          if (!marked.success) {
            out.push({ kind: "not owed", review: due.review });
            continue;
          }
        }
        const sentFrom = yield* requestsSoFar;
        const one = yield* Effect.result(s.sendPost(due, now));
        let why: string;
        let stored = false;
        let onGitHub = false;
        if (one._tag === "Failure") {
          stored = true;
          why = said(one.failure);
        } else if (one.success.kind === "left owed") {
          why = one.success.why;
          onGitHub = one.success.onGitHub;
        } else if (one.success.kind === "limited") {
          // Held by limits at or past its bound, this try was its last: given up, saying which
          // held it, the limit still told. One the store fails to give up stays owed, limited; one another writer settled
          // meanwhile is not owed, limited.
          const limit = one.success;
          const gave =
            now - owedFrom >= POST_OWED_MS &&
            !spared(limit, sentFrom, now - owedFrom >= 2 * POST_OWED_MS)
              ? yield* Effect.result(
                  s.abandon(
                    due,
                    now,
                    limit.onGitHub === true,
                    limit.by === "github" ? LIMITS_HELD_POST : BUDGET_HELD_POST,
                  ),
                )
              : undefined;
          if (gave?._tag === "Failure")
            yield* Effect.logWarning("a review's post could not be given up: it stays owed").pipe(
              Effect.annotateLogs({ review: due.review, end: due.end, why: said(gave.failure) }),
            );
          out.push(gave?._tag === "Success" ? { ...gave.success, limited: limit.until } : limit);
          break;
        } else {
          out.push(one.success);
          continue;
        }
        yield* Effect.logWarning(
          stored
            ? "a review's post could not be sent: it stays owed"
            : "a review's post is left owed",
        ).pipe(Effect.annotateLogs({ review: due.review, end: due.end, why }));
        const next = nextTry(owedFrom, now);
        // Owed its bound, this try was its last: left owed by GitHub, it is given up. One the
        // store failed is not: the next pass tries it again.
        if (!stored && now - owedFrom >= POST_OWED_MS) {
          const gave = yield* Effect.result(s.abandon(due, now, onGitHub));
          if (gave._tag === "Success") {
            out.push(gave.success);
            continue;
          }
          yield* Effect.logWarning("a review's post could not be given up: it stays owed").pipe(
            Effect.annotateLogs({ review: due.review, end: due.end, why: said(gave.failure) }),
          );
          out.push({ kind: "failed", review: due.review, why, next });
          continue;
        }
        const kept = yield* Effect.result(p.tried(due, now));
        if (kept._tag === "Failure") {
          yield* Effect.logWarning("a review's post's try could not be kept").pipe(
            Effect.annotateLogs({ review: due.review, end: due.end, why: said(kept.failure) }),
          );
          stored = true;
        }
        out.push(
          stored
            ? { kind: "failed", review: due.review, why, next }
            : { kind: "left owed", review: due.review, why, onGitHub, next },
        );
      }
      return out;
    });
