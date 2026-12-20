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
// - Bounded: at most `SWEEP_RUNS` runs swept an alarm, within `SWEEP_WALL_MS`, on a request
//   counter of its own (`SWEEP_GITHUB_REQUESTS`). Its runs are runner and GitHub calls, each a
//   subrequest: with the queue's 900 and the review's, far under the platform's 10,000.
// - Never fails: a run whose sweep failed, or that a pass past its time or interrupted did not
//   reach, is due again `RETRY_FIRST_MS` on, as the queue retries its own.
import { RequestCount } from "@mergeloop/github";
import type { Swept } from "@mergeloop/requester";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { ALARM_FLOOR_MS, detail, RETRY_FIRST_MS } from "./Hosted.ts";

/** How long a sweep may run in an alarm, after the queue's 5 minutes and the review's 2. */
export const SWEEP_WALL_MS = 60_000;

/** At most the HTTP requests to GitHub one alarm's sweep sends. */
export const SWEEP_GITHUB_REQUESTS = 200;

/** At most the runs one alarm's sweep settles again: the rest wait for the next. */
export const SWEEP_RUNS = 20;

const SLOW = `ran past its ${SWEEP_WALL_MS / 1000} seconds`;

/**
 * Sweeps each of `owing` where due at `now` (`sweepDue`): when the alarm is next due for them, at
 * least `ALARM_FLOOR_MS` on; none where every one settled or was given up. Never fails.
 */
export const runStackSweep = (
  owing: ReadonlyArray<string>,
  now: number,
  sweepDue: (id: string, now: number) => Effect.Effect<Swept, unknown>,
): Effect.Effect<Option.Option<number>> =>
  Effect.gen(function* () {
    const answered = new Map<string, number | undefined>();
    const pass = Effect.gen(function* () {
      let swept = 0;
      for (const id of owing) {
        if (swept >= SWEEP_RUNS) return;
        const s = yield* Effect.exit(sweepDue(id, now));
        if (Exit.isFailure(s)) {
          yield* Effect.logWarning("a stack run's sweep failed").pipe(
            Effect.annotateLogs({ run: id, detail: detail(s.cause) }),
          );
          continue;
        }
        answered.set(id, s.value.next);
        if (s.value.ran) swept++;
      }
    }).pipe(
      Effect.provideService(RequestCount, { count: 0, limit: SWEEP_GITHUB_REQUESTS }),
      Effect.timeoutOrElse({ duration: SWEEP_WALL_MS, orElse: () => Effect.die(SLOW) }),
    );
    const exit = yield* Effect.exit(pass);
    if (Exit.isFailure(exit))
      yield* Effect.logWarning("a repo's stack sweep stopped short").pipe(
        Effect.annotateLogs({ detail: detail(exit.cause) }),
      );
    const due = owing.flatMap((id) => {
      const next = answered.has(id) ? answered.get(id) : now + RETRY_FIRST_MS;
      return next === undefined ? [] : [next];
    });
    return due.length === 0
      ? Option.none()
      : Option.some(Math.max(Math.min(...due), now + ALARM_FLOOR_MS));
  });
