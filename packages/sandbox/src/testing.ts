// What a requester's tests use in place of the platform (`@mergeloop/sandbox/testing`), never what
// a Worker is built from.
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import type * as D from "./delivered.ts";
import { endingOf } from "./delivered.ts";
import type { RunnerApi, Runners } from "./front.ts";
import * as JR from "./JobRunner.ts";
import * as R from "./runner.ts";
import { harness } from "./testing/harness.ts";

export { custodyStore, harness, PR, settle } from "./testing/harness.ts";
export { PARAMS, RESTACK, requestOf, SETTINGS, TRUNK_SHA } from "./testing/request.ts";

/**
 * Runners in memory, one for each key, made by `make` on the key's first use and kept: as the
 * platform's namespace finds a job's object by its key. Calls that ask for one key at once are
 * handed the one runner; a `make` that fails is forgotten, for the next call to try again.
 *
 * What a test on it cannot show: an object evicted and loaded again from its rows; an alarm firing
 * on its own; a value crossing RPC by structured clone; an object made on the platform by the
 * first question asked of it.
 */
export const memoryRunners = <E>(make: (key: string) => Effect.Effect<RunnerApi<E>, E>) => {
  const made = new Map<string, Deferred.Deferred<RunnerApi<E>, E>>();
  const runners: Runners<E> = (key) =>
    Effect.suspend(() => {
      const had = made.get(key);
      if (had !== undefined) return Deferred.await(had);
      const d = Deferred.makeUnsafe<RunnerApi<E>, E>();
      made.set(key, d);
      return make(key).pipe(
        Effect.onExit((exit) =>
          Effect.andThen(
            Effect.sync(() => {
              if (exit._tag === "Failure") made.delete(key);
            }),
            Deferred.done(d, exit),
          ),
        ),
      );
    });
  return { runners, keys: () => [...made.keys()] };
};

/** A real runner in memory, and the harness under it: its record (`h.s.job`), its ports' log. */
export interface Real {
  readonly h: ReturnType<typeof harness>;
  readonly runner: Effect.Success<ReturnType<typeof JR.make>>;
}

/**
 * Real runners in memory, one for each key (`memoryRunners`), each over its own harness: `real`
 * by key, and what each job's program hands back at its done, by its requester id (`programs`),
 * none by default.
 */
export const realRunners = () => {
  const real = new Map<string, Real>();
  const programs = new Map<string, D.Handed>();
  const w = memoryRunners((key) =>
    Effect.suspend(() => {
      const h = harness();
      const program = (job: R.Job) => programs.get(job.request.requesterId);
      const ports: JR.Ports = {
        ...h.ports,
        handed: (job) => program(job) ?? null,
        // Done's check, as the job program's takes what its program handed back.
        check: (job, parts) => {
          const handed = program(job);
          return handed === undefined
            ? h.ports.check(job, parts)
            : Effect.succeed(endingOf({ _tag: "Accepted", ...handed }, parts));
        },
      };
      return Effect.map(JR.make(h.storage, h.alarm, ports), (runner) => {
        real.set(key, { h, runner });
        return runner;
      });
    }),
  );
  return { ...w, real, programs, last: () => [...real.values()].at(-1) as Real };
};

/** The first attempt's first container. */
const FIRST = { attempt: 1, run: 1 };

/** Whether the runner holds the job's result. */
const ended = (real: Real) => {
  const p = real.h.s.job?.phase;
  return p !== undefined && "result" in p;
};
/** What the runner tells of its first attempt, as a requester reads it (`result`). */
const told = (real: Real) => real.runner.result(1);

/**
 * Brings a job that runs a JobBox (a fix, a review, an answer) to a told result: its spec taken,
 * then its done. What is told is what its program hands back (`realRunners`' `programs`): done,
 * with its output, or failed (`Unfinished`), as the program says.
 */
export const toDone = (real: Real) =>
  Effect.gen(function* () {
    yield* real.runner.spec(FIRST);
    yield* real.runner.done(FIRST);
    yield* real.runner.settled;
    return yield* told(real);
  });

/** Brings a job to a told result by its requester's cancel: `Cancelled`. */
export const toCancelled = (real: Real) =>
  Effect.gen(function* () {
    const status = yield* real.runner.status;
    if (status === undefined) throw new Error("no job");
    yield* real.runner.cancel(status.digest);
    yield* real.runner.settled;
    return yield* told(real);
  });

/**
 * Brings a job to a told result by its container gone once it had its spec, with no done: `Lost`,
 * found on the ticks that check it. Runs on the test's clock (`TestClock`).
 */
export const toLost = (real: Real) =>
  Effect.gen(function* () {
    yield* real.runner.spec(FIRST);
    yield* real.runner.settled;
    for (let i = 0; i < 10 && !ended(real); i++) {
      yield* TestClock.adjust(R.TICK_MS);
      yield* real.runner.alarm;
      yield* real.runner.settled;
    }
    return yield* told(real);
  });
