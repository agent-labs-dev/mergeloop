// The review's wake as a repository's alarm runs it: after the queue's steps, never instead of
// them, under its own time; its next time joined to the queue's in the one alarm, and its
// failures counted and backed off on their own.
//
// - Off unless given (`ReviewWake`'s default): it runs nothing and answers no time, so the alarm
//   is what it is without it.
// - It runs only once the queue's alarm `ran`, so never where the queue is idle or failed, and
//   whatever it does (fails, runs past `REVIEW_WALL_MS`, is interrupted) the queue's outcome and
//   its next alarm stand: it answers `failed`, never a failure of the alarm's.
// - Its next time is floored as the queue's is (`ALARM_FLOOR_MS`), and "none" leaves the queue's
//   alone. Failing, it is retried from `RETRY_FIRST_MS` to `RETRY_MAX_MS` as the queue is, its
//   count in a `meta` row of its own (`REVIEW_FAILING`), reset by the first wake that answers.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ALARM_FLOOR_MS, detail, type Ran, RETRY_FIRST_MS, RETRY_MAX_MS } from "./Hosted.ts";

/** How long a review wake may run in an alarm, after the queue's `ALARM_WALL_MS`. */
export const REVIEW_WALL_MS = 2 * 60_000;

/** The review wake's failures in a row, as the alarm keeps them in `meta`. */
export const REVIEW_FAILING = "review.failing";

/**
 * The review's wake for repository `repoId`: its next time, none for no alarm. None by default:
 * no review wake runs.
 */
export const ReviewWake = Context.Reference<{
  readonly wake: Option.Option<(repoId: number) => Effect.Effect<Option.Option<number>, unknown>>;
}>("@mergeloop/server/ReviewWake", { defaultValue: () => ({ wake: Option.none() }) });

/** What a review wake came to in an alarm. */
export type ReviewWoke =
  /** None ran: none is given, or the queue's alarm did not run. */
  | { readonly kind: "off" }
  /** It ran: its next time, none for no alarm. */
  | { readonly kind: "woke"; readonly next: Option.Option<number> }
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

/**
 * The review wake of the repository `repoId` reads after the queue's alarm `ran`, within
 * `REVIEW_WALL_MS`: off where none is given or the queue did not run; no time where the object
 * holds no repository. Never fails, however it ends.
 */
export const runReviewWake = (
  ran: Ran,
  repoId: Effect.Effect<Option.Option<number>, unknown>,
): Effect.Effect<ReviewWoke> =>
  Effect.gen(function* () {
    const { wake } = yield* ReviewWake;
    if (Option.isNone(wake) || ran.kind !== "ran") return { kind: "off" } as ReviewWoke;
    const given = wake.value;
    const run = Effect.flatMap(repoId, (id) =>
      Option.match(id, { onNone: () => Effect.succeed(Option.none<number>()), onSome: given }),
    ).pipe(Effect.timeoutOrElse({ duration: REVIEW_WALL_MS, orElse: () => Effect.die(SLOW) }));
    // In a fiber of its own: an interruption of the wake ends it, not the alarm.
    const exit = yield* Effect.exit(Fiber.join(yield* Effect.forkChild(run)));
    return Exit.isSuccess(exit)
      ? ({ kind: "woke", next: exit.value } as ReviewWoke)
      : ({ kind: "failed", detail: detail(exit.cause) } as ReviewWoke);
  });

/**
 * The alarm the review wake asks for after `woke` at `now`, and its failures now: its next time
 * floored; failed, a retry backed off as the queue's; off, none and no failure.
 */
export const reviewAlarmAfter = (
  now: number,
  woke: ReviewWoke,
  failing: Option.Option<ReviewFailing>,
): { readonly at: number | null; readonly failing: Option.Option<ReviewFailing> } => {
  switch (woke.kind) {
    case "off":
      return { at: null, failing: Option.none() };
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
