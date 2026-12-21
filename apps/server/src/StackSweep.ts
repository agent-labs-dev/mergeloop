// The sweep of a repository's stack runs as its alarm runs it: after the queue's steps and the
// review's wake, never instead of them, under its own time and its own GitHub requests; its next
// time joined to the alarm's, only ever bringing it earlier.
//
// - What it sweeps: the runs whose records are not settled (`stack_records`, read by the index of
//   those alone). None, it runs nothing more. Each is swept where due on the run's own schedule
//   (`sweepDueAt`, a minute after it is first seen, doubling to half an hour), through the
//   adapter's `sweepDue`: a stop the runner did not hear asked again, a restack ref GitHub refused
//   to delete deleted, a later layer refused for now asked again, a count owed back taken back. A
//   run past its job still owing after `SWEEPS_MAX` sweeps is given up there, loudly.
// - Bounded: the reads that build its port and at most `SWEEP_RUNS` runs swept an alarm, the due
//   ones oldest-due first, all within `SWEEP_WALL_MS`, on a request counter of its own
//   (`SWEEP_GITHUB_REQUESTS`). Its runs are runner and GitHub calls, each a subrequest: with the
//   queue's 900 and the review's, far under the platform's 10,000.
// - Its next time kept (`SWEEP_NEXT`), with the runs owing it was for: an alarm before it, for the
//   same runs, reads that row and the limit kept and asks nothing, whatever woke the object, so a
//   run it cannot settle is tried at its own back-off's times. A run new to owing, or one settled,
//   sweeps again at the next alarm.
// - GitHub's rate limit a sweep meets ends the pass and is kept as the review keeps one
//   (`rate_limit_until`): nothing is asked of GitHub by any step before it lifts.
// - Never fails: a run whose sweep failed, or that a pass past its time, interrupted, or whose
//   port could not be built did not reach, is due again after the pass ends, as the queue retries
//   its own: a minute on, doubled with each sweep in a row that failed, up to `RETRY_MAX_MS`, its
//   count kept in a `meta` row of its own (`SWEEP_FAILING`) and logged as an error from
//   `FAILING_AFTER` on. Every time it answers is past the clock as the pass ends.
import { RequestCount } from "@mergeloop/github";
import { limitIn, type Swept } from "@mergeloop/requester";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ALARM_FLOOR_MS, detail, RETRY_FIRST_MS, RETRY_MAX_MS } from "./Hosted.ts";
import { limitCeiling } from "./ReviewAlarm.ts";

/** How long a sweep may run in an alarm, after the queue's 5 minutes and the review's 2. */
export const SWEEP_WALL_MS = 60_000;

/** At most the HTTP requests to GitHub one alarm's sweep sends. */
export const SWEEP_GITHUB_REQUESTS = 200;

/** At most the runs one alarm's sweep settles again: the rest wait for the next. */
export const SWEEP_RUNS = 20;

/** The sweep's failures in a row, as the alarm keeps them in `meta`. */
export const SWEEP_FAILING = "stack.sweep.failing";

/** The sweep failing: since when, and how many sweeps in a row. */
export interface SweepFailing {
  readonly since: number;
  readonly count: number;
}

export const decodeSweepFailing = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ since: Schema.Number, count: Schema.Number })),
);

/**
 * When the sweep is next due, as its last pass left it, for the runs it saw owing then: an alarm
 * before it, those runs still the ones owing, sweeps nothing and reads nothing more. A run
 * settled or one new to owing makes the next alarm sweep again.
 */
export const SWEEP_NEXT = "stack.sweep.next";

/** The sweep's next time, and the runs owing it was for, as `meta` keeps them. */
export interface SweepNext {
  readonly at: number;
  readonly runs: ReadonlyArray<string>;
}

export const decodeSweepNext = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ at: Schema.Number, runs: Schema.Array(Schema.String) })),
);

/**
 * The time `kept` holds the sweep to at `now`, where `owing` are the runs it was for: none past
 * it, or past the longest a limit is kept, which no time it keeps is.
 */
export const notDueBefore = (
  kept: Option.Option<SweepNext>,
  owing: ReadonlyArray<string>,
  now: number,
): number | undefined =>
  Option.isSome(kept) &&
  kept.value.at > now &&
  kept.value.at <= limitCeiling(Number.POSITIVE_INFINITY, now) &&
  kept.value.runs.length === owing.length &&
  kept.value.runs.every((id, i) => id === owing[i])
    ? kept.value.at
    : undefined;

/** How long a sweep that is the `count`th in a row to fail waits: a minute, doubling, to the bound. */
export const retryWait = (count: number): number =>
  Math.min(RETRY_FIRST_MS * 2 ** Math.min(Math.max(count, 1) - 1, 30), RETRY_MAX_MS);

/** The failures after a sweep at `now` that `failed`, or not, from what they `was`. */
export const failingAfter = (
  was: Option.Option<SweepFailing>,
  failed: boolean,
  now: number,
): Option.Option<SweepFailing> =>
  failed
    ? Option.some({
        since: Option.match(was, { onNone: () => now, onSome: (f) => f.since }),
        count: Option.match(was, { onNone: () => 1, onSome: (f) => f.count + 1 }),
      })
    : Option.none();

/** The sweep's next time while GitHub's limit the queue keeps holds the repo `until`. */
export const heldUntil = (until: number, now: number): number =>
  Math.max(until, now + ALARM_FLOOR_MS);

const SLOW = `ran past its ${SWEEP_WALL_MS / 1000} seconds`;

/** What sweeps the runs: the adapter's, over the runners' port. */
export interface Sweeper {
  readonly dueAt: (id: string, now: number) => Effect.Effect<number | undefined, unknown>;
  readonly sweepDue: (id: string, now: number) => Effect.Effect<Swept, unknown>;
}

/**
 * Sweeps each of `owing` due at `now`, oldest-due first, over the sweeper `of` builds: when the
 * alarm is next due for them, at least `ALARM_FLOOR_MS` past the clock as it ends; none where
 * every one settled or was given up. Never fails.
 */
export const runStackSweep = <R>(
  owing: ReadonlyArray<string>,
  now: number,
  of: Effect.Effect<Sweeper, unknown, R>,
  /** How long a run waits that failed, or that a pass cut short did not reach. */
  wait: number = RETRY_FIRST_MS,
  /**
   * Counted up for each read or sweep that failed, and for a pass cut short: the last's cause;
   * when GitHub's rate limit one met lifts, which ends the pass: nothing is asked past it; and the
   * runs it settled, or gave up, owing no more.
   */
  failures: { count: number; detail?: string; limited?: number; settled?: Set<string> } = {
    count: 0,
  },
): Effect.Effect<Option.Option<number>, never, R> =>
  Effect.gen(function* () {
    const answered = new Map<string, number | undefined>();
    /** The due runs past the alarm's bound: healthy, due a minute on, whatever failed. */
    const capped = new Set<string>();
    const pass = Effect.gen(function* () {
      const sweeper = yield* of;
      const due: Array<readonly [string, number]> = [];
      for (const id of owing) {
        const at = yield* Effect.exit(sweeper.dueAt(id, now));
        if (Exit.isFailure(at)) {
          failures.count++;
          failures.detail = detail(at.cause);
          yield* failed(id, at.cause);
        } else if (at.value === undefined || at.value > now) {
          answered.set(id, at.value);
          if (at.value === undefined) failures.settled?.add(id);
        } else due.push([id, at.value]);
      }
      // The oldest due first, so the runs past the bound wait at most their turn.
      due.sort((a, b) => a[1] - b[1]);
      let swept = 0;
      for (const [id] of due) {
        if (failures.limited !== undefined) break;
        if (swept >= SWEEP_RUNS) {
          capped.add(id);
          continue;
        }
        const s = yield* Effect.exit(sweeper.sweepDue(id, now));
        if (Exit.isFailure(s)) {
          if (limited(failures, s.cause)) break;
          failures.count++;
          failures.detail = detail(s.cause);
          yield* failed(id, s.cause);
          continue;
        }
        answered.set(id, s.value.next);
        if (s.value.next === undefined) failures.settled?.add(id);
        if (s.value.ran) swept++;
        if (s.value.limited !== undefined) failures.limited = s.value.limited;
      }
    }).pipe(
      Effect.provideService(RequestCount, { count: 0, limit: SWEEP_GITHUB_REQUESTS }),
      Effect.timeoutOrElse({ duration: SWEEP_WALL_MS, orElse: () => Effect.die(SLOW) }),
    );
    const exit = yield* Effect.exit(pass);
    if (Exit.isFailure(exit)) {
      failures.count++;
      failures.detail = detail(exit.cause);
    }
    if (Exit.isFailure(exit))
      yield* Effect.logWarning("a repo's stack sweep stopped short").pipe(
        Effect.annotateLogs({ detail: detail(exit.cause) }),
      );
    // From the clock as the pass ends: a time before it would be an alarm the platform runs at once.
    const done = Math.max(now, yield* Clock.currentTimeMillis);
    const times = owing.flatMap((id) => {
      const next = answered.has(id)
        ? answered.get(id)
        : done + (capped.has(id) ? RETRY_FIRST_MS : wait);
      return next === undefined ? [] : [next];
    });
    return times.length === 0
      ? Option.none()
      : Option.some(Math.max(Math.min(...times), done + ALARM_FLOOR_MS));
  });

/** Whether `cause` is GitHub's rate limit: kept in `failures` as when it lifts, not as a failure. */
const limited = (failures: { limited?: number }, cause: Cause.Cause<unknown>): boolean => {
  const until = limitIn(cause);
  if (until !== undefined) failures.limited = until;
  return until !== undefined;
};

const failed = (id: string, cause: Parameters<typeof detail>[0]) =>
  Effect.logWarning("a stack run's sweep failed").pipe(
    Effect.annotateLogs({ run: id, detail: detail(cause) }),
  );
