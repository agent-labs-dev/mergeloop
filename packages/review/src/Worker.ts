// The review worker's take of a review, as the Rust's `crates/mergepatrol/src/review.rs` takes
// one (`next`, `review`, `retry_after_error`), up to where its run would begin: the claim, the PR
// read again (`preflight`), and the PR's own refusals. Each ends as the Rust's does:
//
// - nothing to claim; or the review, claimed under the store's fence (`claim`), which a later
//   claim of the same review ends;
// - the PR pushed to (its head no longer the review's) or no longer told to merge: stale;
// - a read outside the PR that failed: tried again `RETRY_AFTER_MS` on while it has attempts
//   left (`retries`), else ended failed, said on the PR's activity as the Rust says it;
// - a fork's PR, or one of more files than the agent reviews: refused, for the conclusion to end
//   (`Unreviewed`), never tried again;
// - else ready to run, with what its run goes on from.
//
// Every write is the store's, fenced by the claim: one made after its review was claimed again,
// or ended, writes nothing. Nothing here runs a review yet: the worker is woken in a later step.
import { type PrNumber, Provider, RepoConfig, Review, type ReviewSettings } from "@mergeloop/core";
import {
  describeGitHub,
  GitHubRateLimited,
  isBudgetExceeded,
  isGitHubError,
  LIMIT_UNTOLD_SECS,
  RequestCount,
} from "@mergeloop/github";
import {
  answersFor,
  type EndSaid,
  type ReviewDone,
  type ReviewRecord,
  type ReviewStore,
} from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  answeredBefore,
  budgetOf,
  carried,
  type Earlier,
  ended,
  heldLine,
  refused,
  sentBackBefore,
} from "./Decide.ts";
import { endSaid } from "./Keys.ts";

/** How many runs may fail on errors outside the PR before a human reviews it instead. */
export const ATTEMPTS = 3;
/** How long a review that failed outside the PR waits before it is tried again. */
export const RETRY_AFTER_MS = 60_000;
/** How long a worker holds a review it claimed before another may claim it: the Rust's `STALE`. */
export const LEASE_MS = 45 * 60_000;
/** What a review without a key for its model fails with: never tried again. */
export const NO_KEY = "No model API key";
/** What a review that could not start says, once its attempts are spent. */
export const NOT_STARTED = "The automatic review could not start after the retry limit.";

/** How long a review may wait to start, paused by limits: past it, the next pause ends it. */
export const HELD_FOR_MS = 24 * 60 * 60 * 1000;

/** A review ended for GitHub's limits that held it, waiting to start, past `HELD_FOR_MS`. */
export const HELD = heldLine({ ran: false, by: "limits", hours: HELD_FOR_MS / 3_600_000 });

/** A review ended for MergeLoop's own request budget that held it, waiting to start, past it. */
export const HELD_BY_BUDGET = heldLine({
  ran: false,
  by: "budget",
  hours: HELD_FOR_MS / 3_600_000,
});

/** Whether a review failing with `why` outside the PR is tried again, on its `attempts`. */
export const retries = (attempts: number, why: string): boolean =>
  attempts + 1 < ATTEMPTS && !why.startsWith(NO_KEY);

/** The PR as GitHub has it now. */
export interface PullNow {
  readonly head: string;
  readonly fork: boolean;
  /** The branch it is based on, and the trunk it merges into: the same, but for a stack's layer. */
  readonly base: string;
  readonly trunk: string;
  /** Its repository is private: its runs are counted as a private repo's. */
  readonly private: boolean;
  /** Every file the PR changes. */
  readonly changedFiles: number;
}

/**
 * Whether the PR is told to merge and, where it is, the repo's settings and the review's bars.
 * Read in the Rust's order: the repo's settings first (whether the PR is told to merge is read
 * under them), and only the bars after, so a PR no longer told to merge goes stale without them.
 */
export type Told =
  | { readonly requested: false }
  | {
      readonly requested: true;
      readonly settings: RepoConfig.RepoSettings;
      readonly bars: ReviewSettings.ReviewSettings;
    };

/** A thread of MergeLoop's on the PR, as the run's request reads it. */
export interface ThreadRead {
  readonly resolved: boolean;
  /** Its first comment, which holds the finding's mark. */
  readonly body: string;
  readonly reply: Option.Option<{ readonly body: string }>;
}

export interface WorkerDeps {
  readonly place: {
    readonly installationId: number;
    readonly repoId: number;
    readonly publicUrl: string;
  };
  /** The repo, `owner/name`. */
  readonly repo: string;
  readonly store: Pick<
    ReviewStore["Service"],
    | "claimReview"
    | "staleReview"
    | "retryReview"
    | "reviewsOf"
    | "waitReview"
    | "attemptsAwaiting"
    | "deliveryDue"
    | "waitingSince"
  >;
  /** MergeLoop's threads on the PR. */
  readonly threads: (pr: PrNumber) => Effect.Effect<ReadonlyArray<ThreadRead>, unknown>;
  /** A branch's head. */
  readonly headOf: (branch: string) => Effect.Effect<string, unknown>;
  /**
   * The run asked of the job runner through the review's requester (`reviewStarts`), the repo
   * private or not, as it answered.
   */
  readonly start: (ask: RunAsk, isPrivate: boolean) => Effect.Effect<StartAnswer, unknown>;
  /** The workspace's credential for `provider`'s models: none, a key, or a plan's login. */
  readonly credential: (
    provider: Provider.Provider,
  ) => Effect.Effect<Option.Option<{ readonly onPlan: boolean }>, unknown>;
  readonly pull: (pr: PrNumber) => Effect.Effect<PullNow, unknown>;
  /** In the Rust's order: the repo's settings, whether the PR is told to merge, the bars. */
  readonly told: (pr: PrNumber, now: PullNow) => Effect.Effect<Told, unknown>;
  /** The files changed between two commits. */
  readonly filesChanged: (base: string, head: string) => Effect.Effect<number, unknown>;
  /**
   * Ends review `r` failed with `done` and records `said`, how it ended, on the PR's activity
   * where its lane holds it, in one commit (`finishReviewSaying`): whether it ended it. Its key
   * names the end (`endSaid`).
   */
  readonly failed: (
    r: ReviewRecord,
    done: ReviewDone,
    said: EndSaid,
    now: number,
  ) => Effect.Effect<boolean, unknown>;
}

/** Why the agent does not review, for the conclusion to end the review with. */
export interface Unreviewed {
  readonly why: string;
  readonly refused: boolean;
  /** A limit its run's budget reached, on an earlier head: a run on it reaches it again. */
  readonly ranOut?: Review.RanOut;
}

/**
 * The reviews of earlier heads a run goes on from, newest first: the Rust's `earlier_reviews`, of
 * the same branch, or either of any. The Rust keeps no branch: this differs on purpose.
 */
export const earlierOf = (r: ReviewRecord, all: ReadonlyArray<ReviewRecord>): Array<ReviewRecord> =>
  all.filter(
    (e) =>
      e.id !== r.id &&
      Option.match(r.trunk, { onNone: () => true, onSome: (t) => answersFor(e, t) }) &&
      e.headSha !== r.headSha &&
      e.status !== "pending" &&
      e.status !== "running" &&
      e.status !== "stale",
  );

/**
 * What the last review sent back, each with its thread's last reply, unless MergeLoop wrote it,
 * and whether the thread is resolved, and the head it was of: the Rust's `earlier`.
 */
export const sentBackOf = (
  earlier: ReadonlyArray<Earlier>,
  threads: ReadonlyArray<ThreadRead>,
): { readonly reviewed: string | null; readonly sentBack: ReadonlyArray<Review.SentBack> } =>
  Option.match(sentBackBefore(earlier), {
    onNone: () => ({ reviewed: null, sentBack: [] }),
    onSome: (last) => ({
      reviewed: last.head,
      sentBack: last.findings.map((finding) => {
        const title = Review.threadTitle(finding.title);
        const t = threads.find((t) => Option.getOrUndefined(Review.findingTitle(t.body)) === title);
        const reply = Option.getOrUndefined(
          Option.flatMap(Option.fromNullishOr(t), (t) => t.reply),
        );
        return {
          finding,
          reply:
            reply === undefined || Review.REPLY_MARKS.some((m) => reply.body.includes(m))
              ? ""
              : reply.body,
          resolved: t?.resolved ?? false,
        };
      }),
    }),
  });

const encodeSettings = Schema.encodeSync(RepoConfig.RepoSettings);

/**
 * A limit a call met, by its class: GitHub's rate limit (`GitHubRateLimited`), and when it lifts;
 * or MergeLoop's own request budget for one wake spent (`GitHubBudgetExceeded`), which lifts at
 * the next wake. Its kind says which line a give-up on it says.
 */
export interface Limit {
  readonly by: "github" | "budget";
  readonly until: Option.Option<number>;
}

/** Where `e` is GitHub's rate limit, or MergeLoop's request budget spent: which, and when it lifts. */
export const limitOf = (e: unknown): Option.Option<Limit> =>
  e instanceof GitHubRateLimited
    ? Option.some({ by: "github", until: Option.some(DateTime.toEpochMillis(e.until)) })
    : isBudgetExceeded(e)
      ? Option.some({ by: "budget", until: Option.none() })
      : Option.none();

/**
 * How many requests the wake has sent so far, as its counter in the fiber says: what a unit reads
 * as it begins (`spared`).
 */
export const requestsSoFar: Effect.Effect<number> = RequestCount.use((c) =>
  Effect.succeed(c.count),
);

/**
 * Whether `limit`, met past its unit's day by a unit that began at request `from` of its wake, is
 * not that unit's last try: MergeLoop's own budget, met by a unit that did not begin on a fresh
 * budget (earlier work in the wake spent some of it), before twice its day (`twice`). Such a unit
 * waits for the next wake, where it is earlier in line. A unit that began on a fresh budget had a
 * whole wake to itself; and past twice its day, every unit met by the budget is ended or given up.
 */
export const spared = (limit: Limit, from: number, twice: boolean): boolean =>
  limit.by === "budget" && from > 0 && !twice;

/** How long a spent budget, a limit with no time, is waited out: the next wake's. */
export const LIMIT_UNTOLD_MS = LIMIT_UNTOLD_SECS * 1000;

/** How long from `now` a limit that lifts `until` (none: a spent budget) is waited out. */
export const limitWait = (until: Option.Option<number>, now: number): number =>
  Option.match(until, { onNone: () => LIMIT_UNTOLD_MS, onSome: (t) => Math.max(0, t - now) });

/** What the take of a review came to. */
export type Taken =
  | { readonly kind: "none" }
  /**
   * A read met GitHub's rate limit, or the calls' budget spent: its claim given back until the
   * limit lifts, no attempt spent; when, where GitHub said.
   */
  | {
      readonly kind: "limited";
      readonly review: ReviewRecord;
      readonly until: Option.Option<number>;
    }
  | {
      /** `lost`: its claim over, nothing written. `waiting`: taken again later, no attempt spent. */
      readonly kind: "stale" | "retried" | "failed" | "lost" | "waiting";
      readonly review: ReviewRecord;
      /** Ended, or lost, on a limit that still holds: when it lifts, for the pass to wait it out. */
      readonly limited?: Option.Option<number>;
    }
  | {
      readonly kind: "unreviewed";
      readonly review: ReviewRecord;
      readonly unreviewed: Unreviewed;
    }
  | {
      readonly kind: "ready";
      readonly review: ReviewRecord;
      readonly pull: PullNow;
      readonly told: Extract<Told, { readonly requested: true }>;
      readonly files: number;
    };

/**
 * What a review's run is asked from: the review requester's `ReviewAsk`, which the object hands
 * on to its starts (a type the server checks the two against).
 */
export interface RunAsk {
  readonly place: WorkerDeps["place"];
  readonly repo: string;
  readonly pr: number;
  readonly review: number;
  readonly attempt: number;
  readonly head: string;
  readonly trunk: string;
  readonly onto: string;
  readonly below: string | null;
  readonly fork: boolean;
  readonly settings: unknown;
  readonly onPlan: boolean;
  readonly depth: ReviewSettings.Depth;
  readonly since: string | null;
  readonly reviewed: string | null;
  readonly answered: ReadonlyArray<Review.Answered>;
  readonly sentBack: ReadonlyArray<Review.SentBack>;
  readonly files: number;
}

/**
 * What a run's start came to, as the port says the requester's answer: started, or attached to a
 * run of the review the runner holds; not yet (still being taken, its answer lost, or the runner
 * unable to say); refused for good (a request the runner never takes); or failed for now.
 */
export type StartAnswer =
  | { readonly kind: "started" }
  | {
      readonly kind: "not yet" | "refused" | "at capacity" | "for now" | "lost";
      readonly why: string;
    };

/**
 * The job runner's own limits on a run, as `@mergeloop/sandbox`'s runner keeps them (the server's
 * tests pin each to it): its stale window, in which a run it is still taking goes through or
 * rolls back; its container's boot; the run itself; and the settling of its model calls.
 */
export const RUNNER_STALE_MS = 60_000;
export const RUNNER_BOOT_MS = 5 * 60_000;
export const RUNNER_RUN_MS = 42 * 60_000;
export const RUNNER_SETTLE_MS = 60_000;
/** The longest a review's run can take before the runner delivers it or gives it up. */
export const RUN_BOUND_MS = RUNNER_STALE_MS + RUNNER_BOOT_MS + RUNNER_RUN_MS + RUNNER_SETTLE_MS;
/**
 * How long a start may be not yet, past the time its newest attempt was recorded: the runner's
 * own bound on that run, and one retry's minute. Past it with the runner still unable to say,
 * the review ends failed, its count left standing.
 */
export const NOT_YET_FOR_MS = RUN_BOUND_MS + RETRY_AFTER_MS;
/** What a review whose run could not be told from one in flight says, ended past its bound. */
export const NOT_TOLD =
  "The automatic review ended: the job runner could not say whether its run was still going, past the longest a run takes.";

/** Taken as far as its run's ask: the run's request facts, or why there is no run. */
export type Prepared =
  | Exclude<Taken, { readonly kind: "ready" }>
  | {
      readonly kind: "asking";
      readonly review: ReviewRecord;
      readonly ask: RunAsk;
      readonly private: boolean;
    };

/** Taken as far as its run's start: started, and its review claimed for that run's delivery. */
export type Started =
  | Exclude<Prepared, { readonly kind: "asking" }>
  | { readonly kind: "started"; readonly review: ReviewRecord };

/** The most of a failure's text a review keeps: a store's row holds it whole. */
export const SAID_MAX = 4_000;

/** What a failure that says nothing of itself is kept as, so a review never ends saying nothing. */
export const SAID_NOTHING = "it failed, saying nothing of why";

/**
 * A failure as a review keeps it: a call of GitHub's by its tag, as the queue's loop says one;
 * any other by its message, or as it reads where it has none; made well formed, a lone
 * surrogate replaced; `SAID_NOTHING` where that is empty or only whitespace; cut to `SAID_MAX`,
 * on a whole code point.
 */
export const said = (e: unknown): string => {
  // Well formed first: a lone surrogate, anywhere, is no text a strict JSON reader takes.
  const text = (
    isGitHubError(e)
      ? describeGitHub(e)
      : e instanceof Error && e.message !== ""
        ? e.message
        : String(e)
  ).toWellFormed();
  if (text.trim() === "") return SAID_NOTHING;
  if (text.length <= SAID_MAX) return text;
  // Never half of a surrogate pair: a lone one is no text a strict JSON reader takes.
  const last = text.charCodeAt(SAID_MAX - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? SAID_MAX - 1 : SAID_MAX;
  return `${text.slice(0, end)}…`;
};

/** A review that could not start (or, `summary`, run), ended failed saying why. */
const failedEnd = (why: string, summary = NOT_STARTED): ReviewDone => ({
  refused: false,
  ranOut: Option.none(),
  status: "failed",
  error: Option.some(why),
  summary,
  findings: [],
  asked: [],
});

export const worker = (deps: WorkerDeps) => {
  const { store } = deps;
  /** The newest run of the review sent and not yet concluded, if any. */
  const newestAwaited = (r: ReviewRecord) =>
    Effect.map(store.attemptsAwaiting(r.id), (all) =>
      all.filter((a) => a.attempt.kind === "review").at(-1),
    );

  /** Whether that run could still be in flight at `now`: within `NOT_YET_FOR_MS` of its record. */
  const mayRun = (newest: { readonly awaitedAt: number } | undefined, now: number) =>
    newest !== undefined && now < newest.awaitedAt + NOT_YET_FOR_MS;

  /** Gives the review's claim back to be taken again a minute on, no attempt spent. */
  const waiting = (r: ReviewRecord, now: number) =>
    Effect.map(store.waitReview(r.id, r.claim, RETRY_AFTER_MS, now), (wrote) =>
      wrote ? ({ kind: "waiting", review: r } as const) : ({ kind: "lost", review: r } as const),
    );

  /**
   * A review that failed with `why` outside the PR: tried again later while it has attempts
   * left, else ended failed, its end said on the PR's activity in the same commit. While a run of
   * it could still be in flight, it waits instead: no attempt spent, nothing ended.
   */
  const afterError = (r: ReviewRecord, why: string, now: number) =>
    Effect.gen(function* () {
      if (mayRun(yield* newestAwaited(r), now)) return yield* waiting(r, now);
      // A claim that ended while the reads were in flight writes nothing: said as lost.
      if (retries(r.attempts, why))
        return (yield* store.retryReview(r.id, r.claim, why, RETRY_AFTER_MS, now))
          ? ({ kind: "retried", review: r } as const)
          : ({ kind: "lost", review: r } as const);
      const done = failedEnd(why);
      return (yield* deps.failed(r, done, endSaid(r, ended(done, done.status)), now))
        ? ({ kind: "failed", review: r } as const)
        : ({ kind: "lost", review: r } as const);
    });

  /**
   * A read that met a limit (`limitOf`): the review's claim given back until it lifts
   * (`limitWait`), no attempt spent. Limited whether or not the claim was still its own: the
   * limit is the installation's, not the review's. A review waiting to start `HELD_FOR_MS` or
   * longer ends failed instead, saying which limit held it, under its claim, the limit still told;
   * never while a run of it may be in flight (`mayRun`), whose delivery is its end, nor where the
   * budget spared it (`spared`, the take begun at request `from`). Where the store fails, the
   * review stays as it was, and the limit is still told.
   */
  const paused = (r: ReviewRecord, limit: Limit, now: number, from: number) =>
    Effect.catch(pausing(r, limit, now, from), (e) =>
      Effect.as(
        Effect.logWarning(
          "a review's pause on a limit could not be kept: the limit still stops the pass",
        ).pipe(Effect.annotateLogs({ review: r.id, why: said(e) })),
        { kind: "limited", review: r, until: limit.until } as const,
      ),
    );

  const pausing = (r: ReviewRecord, limit: Limit, now: number, from: number) =>
    Effect.gen(function* () {
      const until = limit.until;
      const since = yield* store.waitingSince(r.id);
      const waited = Option.isSome(since) ? now - since.value : 0;
      const held = Option.isSome(since) && waited >= HELD_FOR_MS;
      if (
        held &&
        !spared(limit, from, waited >= 2 * HELD_FOR_MS) &&
        !mayRun(yield* newestAwaited(r), now)
      ) {
        const line = limit.by === "github" ? HELD : HELD_BY_BUDGET;
        const done = failedEnd(line, line);
        return (yield* deps.failed(r, done, endSaid(r, ended(done, done.status)), now))
          ? ({ kind: "failed", review: r, limited: until } as const)
          : ({ kind: "lost", review: r, limited: until } as const);
      }
      yield* store.waitReview(r.id, r.claim, limitWait(until, now), now);
      return { kind: "limited", review: r, until } as const;
    });

  /** A step outside the PR, its failure taken as `afterError` takes it, or paused on a limit. */
  const outside = <A>(
    r: ReviewRecord,
    now: number,
    step: Effect.Effect<A, unknown>,
    from: number,
  ) =>
    Effect.matchEffect(step, {
      onFailure: (e) =>
        Effect.map(
          Option.match(limitOf(e), {
            onNone: (): Effect.Effect<Taken, unknown> => afterError(r, said(e), now),
            onSome: (limit) => paused(r, limit, now, from),
          }),
          (t) => ({ ok: false, t }) as const,
        ),
      onSuccess: (a) => Effect.succeed({ ok: true, a } as const),
    });

  /**
   * A step of a review's run that failed outside the PR: tried again later while it has attempts
   * left, else handed to the conclusion with its error, as the Rust's run's failure is. While a
   * run of it could still be in flight, it waits instead, as `afterError` does.
   */
  const runError = (r: ReviewRecord, why: string, now: number) =>
    Effect.gen(function* () {
      if (mayRun(yield* newestAwaited(r), now)) return yield* waiting(r, now);
      if (!retries(r.attempts, why))
        // A delivery that handed the review's end on meanwhile leaves this failure nothing to end.
        return Option.isSome(yield* store.deliveryDue(r.id))
          ? ({ kind: "lost", review: r } as const)
          : ({ kind: "unreviewed", review: r, unreviewed: { why, refused: false } } as const);
      // A claim that is over retries nothing: said as lost, not retried.
      return (yield* store.retryReview(r.id, r.claim, why, RETRY_AFTER_MS, now))
        ? ({ kind: "retried", review: r } as const)
        : ({ kind: "lost", review: r } as const);
    });

  /** A read of the run's failure: paused on a limit, else as `runError` takes it. */
  const readError = (r: ReviewRecord, e: unknown, now: number, from: number) =>
    Option.match(limitOf(e), {
      onNone: (): Effect.Effect<Taken, unknown> => runError(r, said(e), now),
      onSome: (limit) => paused(r, limit, now, from),
    });

  /**
   * Claims the next review due at `now`, and takes it as far as its run: `from`, where the wake's
   * requests stood as the pass began it (`spared`), for its prep and start and its own end too.
   */
  const take = (now: number, from = 0): Effect.Effect<Taken, unknown> =>
    Effect.gen(function* () {
      const claimed = yield* store.claimReview(LEASE_MS, now);
      if (Option.isNone(claimed)) return { kind: "none" } as const;
      const r = claimed.value;
      // A claim that ended, or an end a delivery handed on meanwhile, drops nothing: said as lost.
      const stale = () =>
        Effect.map(store.staleReview(r.id, r.claim, now), (wrote) =>
          wrote ? ({ kind: "stale", review: r } as const) : ({ kind: "lost", review: r } as const),
        );
      const pulled = yield* outside(r, now, deps.pull(r.number), from);
      if (!pulled.ok) return pulled.t;
      const pull = pulled.a;
      // A fork's head is its pull ref's, which its GraphQL lags behind: it is not checked.
      if (!pull.fork && pull.head !== r.headSha) return yield* stale();
      // Made for another branch than the PR merges into now: the gate starts it again for that one.
      if (!answersFor(r, pull.trunk)) return yield* stale();
      const read = yield* outside(r, now, deps.told(r.number, pull), from);
      if (!read.ok) return read.t;
      // No longer told to merge: dropped, nothing run, nothing posted.
      const told = read.a;
      if (!told.requested) return yield* stale();
      // The files its agent reads: those since an approved head, else all the PR's.
      const counted = yield* Effect.result(
        Option.match(r.sinceHead, {
          onNone: () => Effect.succeed(pull.changedFiles),
          onSome: (since) => deps.filesChanged(since, pull.head),
        }),
      );
      const refusal = counted._tag === "Success" ? refused(pull.fork, counted.success) : undefined;
      if (refusal !== undefined && Option.isSome(refusal))
        return {
          kind: "unreviewed",
          review: r,
          unreviewed: { why: refusal.value, refused: true },
        } as const;
      if (counted._tag === "Failure") return yield* readError(r, counted.failure, now, from);
      return { kind: "ready", review: r, pull, told, files: counted.success } as const;
    });

  /**
   * MergeLoop's threads on the PR, for the run's request. Unlike the Rust, on purpose: GitHub's
   * rate limit, or the calls' budget, spent fails the read as the run's other reads fail (paused
   * until it lifts), so the run is never asked with the author's replies erased by a limit.
   * Only a plain failure, or none found, is no threads, said once.
   */
  const threadsOf = (r: ReviewRecord) =>
    Effect.catch(deps.threads(r.number), (e: unknown) =>
      e instanceof GitHubRateLimited || isBudgetExceeded(e)
        ? Effect.fail(e)
        : Effect.as(
            Effect.logWarning("the review goes on without MergeLoop's threads on the PR").pipe(
              Effect.annotateLogs({ review: r.id, why: said(e) }),
            ),
            [] as ReadonlyArray<ThreadRead>,
          ),
    );

  /**
   * What a ready review's run goes on from, in the Rust's order: the earlier heads' reviews, their
   * threads (`threadsOf`), the base's head, and the workspace's credential. No
   * credential, or a limit an earlier head's run reached on this very budget: no run.
   */
  const prepare = (t: Extract<Taken, { readonly kind: "ready" }>, now: number, from = 0) =>
    Effect.gen(function* () {
      const r = t.review;
      const { settings, bars } = t.told;
      const [provider, model] = RepoConfig.agentModel(settings.agent, "review");
      const read = yield* Effect.result(
        Effect.all({
          earlier: Effect.map(store.reviewsOf(r.number, Number.MAX_SAFE_INTEGER), (all) =>
            earlierOf(r, all),
          ),
          threads: threadsOf(r),
          onto: deps.headOf(t.pull.base),
          credential: deps.credential(provider),
        }),
      );
      if (read._tag === "Failure") return yield* readError(r, read.failure, now, from);
      const { earlier, threads, onto, credential } = read.success;
      const unreviewed = (u: Unreviewed): Prepared => ({
        kind: "unreviewed",
        review: r,
        unreviewed: u,
      });
      if (Option.isNone(credential))
        return unreviewed({
          why: `${NO_KEY} in the workspace's settings for ${Provider.name(provider)}: the agent cannot review.`,
          refused: false,
        });
      const budget = budgetOf(
        { provider, model, effort: settings.agent.effort, depth: bars.depth },
        t.files,
      );
      const spent = carried(earlier, budget);
      if (Option.isSome(spent))
        return unreviewed({ why: spent.value.why, refused: false, ranOut: spent.value.ranOut });
      const { reviewed, sentBack } = sentBackOf(earlier, threads);
      const ask: RunAsk = {
        place: deps.place,
        repo: deps.repo,
        pr: r.number,
        review: r.id,
        // Each claim of a review is its own attempt, by its own id.
        attempt: r.claim,
        head: r.headSha,
        trunk: t.pull.trunk,
        onto,
        below: t.pull.base === t.pull.trunk ? null : t.pull.base,
        fork: t.pull.fork,
        settings: encodeSettings(settings),
        onPlan: credential.value.onPlan,
        depth: bars.depth,
        since: Option.getOrNull(r.sinceHead),
        reviewed,
        answered: answeredBefore(earlier),
        sentBack,
        files: t.files,
      };
      return { kind: "asking", review: r, ask, private: t.pull.private } satisfies Prepared;
    });

  /**
   * Starts the run of a review asked for, through the review's requester. Started, or attached:
   * the review stays claimed for that run's delivery. Not yet, or failed for now: tried again as
   * the take's reads are, then handed on; a limit pauses it as it pauses them. Refused for good: handed to the conclusion, never tried
   * again.
   */
  const start = (p: Extract<Prepared, { readonly kind: "asking" }>, now: number, from = 0) =>
    Effect.gen(function* () {
      const r = p.review;
      const answered = yield* Effect.result(deps.start(p.ask, p.private));
      if (answered._tag === "Failure") return yield* readError(r, answered.failure, now, from);
      const a = answered.success;
      switch (a.kind) {
        case "started":
          return { kind: "started", review: r } satisfies Started;
        case "lost":
          return { kind: "lost", review: r } satisfies Started;
        case "refused":
          return {
            kind: "unreviewed",
            review: r,
            unreviewed: { why: said(a.why), refused: false },
          } satisfies Started;
        // Waiting for the sandbox, as the Rust waits for a slot: no attempt spent, no bound.
        case "at capacity":
          return yield* waiting(r, now);
        case "not yet":
          return yield* notYet(r, said(a.why), now);
        case "for now":
          return yield* runError(r, said(a.why), now);
      }
    });

  /**
   * The runner may hold the run, and cannot say: it waits, no attempt spent, while the run could
   * still be in flight (`NOT_YET_FOR_MS` past its newest attempt's record). Past that, the review
   * ends failed, its count left standing, as a one-PR job leaves a count it cannot settle: told
   * once.
   */
  const notYet = (r: ReviewRecord, why: string, now: number) =>
    Effect.gen(function* () {
      const newest = yield* newestAwaited(r);
      if (newest === undefined || mayRun(newest, now)) return yield* waiting(r, now);
      const done = failedEnd(why, NOT_TOLD);
      if (!(yield* deps.failed(r, done, endSaid(r, ended(done, done.status)), now)))
        return { kind: "lost", review: r } as const;
      // Told once, as the store took the end.
      yield* Effect.logWarning(
        "a review's run could not be told from one in flight past its time: the review ends failed, its count left",
      ).pipe(Effect.annotateLogs({ review: r.id, attempt: newest.attempt.attempt, why }));
      return { kind: "failed", review: r } as const;
    });

  return { take, prepare, start };
};
