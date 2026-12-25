// The review's wake as a repository's alarm runs it: after the queue's steps, never instead of
// them, under its own time; its next time joined to the queue's in the one alarm, and its
// failures counted and backed off on their own.
//
// - Off unless given (`ReviewWake`'s default): it runs nothing and answers no time, so the alarm
//   is what it is without it.
// - It runs only once the queue's alarm `ran`, so never where the queue is idle or failed, and
//   whatever it does (fails, runs past `REVIEW_WALL_MS`, is interrupted) the queue's outcome and
//   its next alarm stand: it answers `failed`, never a failure of the alarm's.
// - Not while GitHub's rate limit, as the queue keeps it (`rate_limit_until`), holds the repo: it
//   is then due when the limit lifts. A limit it meets, where GitHub said when, is kept there for
//   the queue as the queue keeps its own.
// - Its answer is checked first: a time that is not one an alarm can take (`MAX_TIME_MS`) is the
//   wake failing. A limit is kept a day ahead at most, as GitHub's own are (`MAX_RATE_LIMIT_SECS`).
// - Its next time is floored as the queue's is (`ALARM_FLOOR_MS`), and "none" leaves the queue's
//   alone. Failing, it is retried from `RETRY_FIRST_MS` to `RETRY_MAX_MS` as the queue is, its
//   count in a `meta` row of its own (`REVIEW_FAILING`), reset by the first wake that answers.
import { MAX_RATE_LIMIT_SECS } from "@mergeloop/github";
import type { Woke } from "@mergeloop/review";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ALARM_FLOOR_MS, detail, type Ran, RETRY_FIRST_MS, RETRY_MAX_MS } from "./Hosted.ts";

/** How long a review wake may run in an alarm, after the queue's `ALARM_WALL_MS`. */
export const REVIEW_WALL_MS = 2 * 60_000;

/** The review wake's failures in a row, as the alarm keeps them in `meta`. */
export const REVIEW_FAILING = "review.failing";

/** What a review wake answers: its next time (none for no alarm), and GitHub's limit it met. */
export interface ReviewWakeAnswer {
  readonly next: Option.Option<number>;
  /** When a rate limit it met lifts, where GitHub said. */
  readonly limitedUntil: Option.Option<number>;
  /**
   * A post was given up, or an answer that withdrew a finding has its reply settled: the queue's
   * tick is asked at once, to hold the PR as that, or let it go once the thread says why.
   */
  readonly tick?: true;
}

/**
 * What `wake` came to, as the alarm takes it: its next time, and when the limit its last pass met
 * lifts, where GitHub said. A spent request budget is this alarm's own, not GitHub's: it is no
 * limit for the queue, and the wake's next time already waits it out.
 */
export const wakeAnswerOf = (woke: Woke): ReviewWakeAnswer => ({
  next: woke.next,
  limitedUntil: woke.passes.at(-1)?.limited ?? Option.none(),
  ...(woke.passes.some((p) =>
    p.posts.some(
      (s) =>
        s.kind === "given up" ||
        ((s.kind === "answer sent" ||
          s.kind === "answer dropped" ||
          s.kind === "answer given up") &&
          s.withdrew),
    ),
  )
    ? { tick: true as const }
    : {}),
});

/** The review's wake for repository `repoId`. None by default: no review wake runs. */
export const ReviewWake = Context.Reference<{
  readonly wake: Option.Option<(repoId: number) => Effect.Effect<ReviewWakeAnswer, unknown>>;
}>("@mergeloop/server/ReviewWake", { defaultValue: () => ({ wake: Option.none() }) });

/** What a review wake came to in an alarm. */
export type ReviewWoke =
  /** None ran: none is given, or the queue's alarm did not run. */
  | { readonly kind: "off" }
  /** None ran: GitHub's rate limit holds the repo `until`. */
  | { readonly kind: "held"; readonly until: number }
  /** It ran: what it answered. */
  | ({ readonly kind: "woke" } & ReviewWakeAnswer)
  /** It failed, ran past its time, or was interrupted: what, for the log. */
  | { readonly kind: "failed"; readonly detail: string };

/** A review wake failing: since when, and how many in a row. */
export interface ReviewFailing {
  readonly since: number;
  readonly count: number;
}

export const decodeReviewFailing = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ since: Schema.Number, count: Schema.Number })),
);

const SLOW = `ran past its ${REVIEW_WALL_MS / 60_000} minutes`;

/** The latest time a `Date`, and so an alarm, holds: a time past it, or not finite, is none. */
export const MAX_TIME_MS = 8.64e15;

const isTime = (t: number) => Number.isFinite(t) && Math.abs(t) <= MAX_TIME_MS;

/** Where `answer` holds a time that is not one, what of it. */
const unfit = (answer: ReviewWakeAnswer): string | undefined =>
  Option.exists(answer.next, (t) => !isTime(t))
    ? `answered a next time that is not one: ${answer.next.pipe(Option.getOrThrow)}`
    : Option.exists(answer.limitedUntil, (t) => !isTime(t))
      ? `answered a limit's end that is not a time: ${answer.limitedUntil.pipe(Option.getOrThrow)}`
      : undefined;

/** A limit the wake met, as kept for the queue: a day after `now` at most. */
export const limitCeiling = (until: number, now: number): number =>
  Math.min(until, now + MAX_RATE_LIMIT_SECS * 1000);

/** A stored time: 0 for none, or for anything that is not one. */
export const finiteOrZero = (v: Option.Option<string>): number => {
  const n = Number(Option.getOrElse(v, () => "0"));
  return isTime(n) ? n : 0;
};

/** The review's failure count as its `meta` row holds it: empty for none. */
export const failingRow = (f: Option.Option<ReviewFailing>): string =>
  Option.match(f, { onNone: () => "", onSome: (v) => JSON.stringify(v) });

const NOTHING: ReviewWakeAnswer = { next: Option.none(), limitedUntil: Option.none() };

/**
 * The review wake of the repository `repoId` reads after the queue's alarm `ran`, within
 * `REVIEW_WALL_MS`, at the clock's now: off where none is given or the queue did not run; held
 * while the
 * limit `limitUntil` reads is ahead; nothing where the object holds no repository. Never fails,
 * however it ends.
 */
export const runReviewWake = (
  ran: Ran,
  reads: {
    readonly repoId: Effect.Effect<Option.Option<number>, unknown>;
    readonly limitUntil: Effect.Effect<number, unknown>;
  },
): Effect.Effect<ReviewWoke> =>
  Effect.gen(function* () {
    const { wake } = yield* ReviewWake;
    if (Option.isNone(wake) || ran.kind !== "ran") return { kind: "off" } as ReviewWoke;
    // Read only once the wake runs: off, nothing is.
    const now = yield* Clock.currentTimeMillis;
    const given = wake.value;
    const run = Effect.gen(function* () {
      const until = yield* reads.limitUntil;
      if (until > now) return { kind: "held", until } as ReviewWoke;
      const id = yield* reads.repoId;
      const answer = Option.isSome(id) ? yield* given(id.value) : NOTHING;
      const bad = unfit(answer);
      if (bad !== undefined) return { kind: "failed", detail: bad } as ReviewWoke;
      return { kind: "woke", ...answer } as ReviewWoke;
    }).pipe(Effect.timeoutOrElse({ duration: REVIEW_WALL_MS, orElse: () => Effect.die(SLOW) }));
    const exit = yield* Effect.exit(run);
    return Exit.isSuccess(exit)
      ? exit.value
      : ({ kind: "failed", detail: detail(exit.cause) } as ReviewWoke);
  });

/**
 * The alarm the review wake asks for after `woke` at `now`, and its failures now: its next time
 * floored; held, when the limit lifts, its failures as they were; failed, a retry backed off as
 * the queue's; off, none and no failure.
 */
export const reviewAlarmAfter = (
  now: number,
  woke: ReviewWoke,
  failing: Option.Option<ReviewFailing>,
): { readonly at: number | null; readonly failing: Option.Option<ReviewFailing> } => {
  switch (woke.kind) {
    case "off":
      return { at: null, failing: Option.none() };
    case "held":
      return { at: Math.max(woke.until, now + ALARM_FLOOR_MS), failing };
    case "woke":
      return {
        at: Option.match(woke.next, {
          onNone: () => null,
          onSome: (at) => Math.max(at, now + ALARM_FLOOR_MS),
        }),
        failing: Option.none(),
      };
    case "failed": {
      const count = Option.match(failing, { onNone: () => 1, onSome: (f) => f.count + 1 });
      const since = Option.match(failing, { onNone: () => now, onSome: (f) => f.since });
      const wait = Math.min(RETRY_FIRST_MS * 2 ** Math.min(count - 1, 30), RETRY_MAX_MS);
      return { at: now + wait, failing: Option.some({ since, count }) };
    }
  }
};
