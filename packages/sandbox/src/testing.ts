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
import { harness, PR } from "./testing/harness.ts";

export { durableStorage } from "./testing/durableStorage.ts";
export { custodyStore, harness, settle } from "./testing/harness.ts";
export { PARAMS, RESTACK, requestOf, SETTINGS, TRUNK_SHA } from "./testing/request.ts";
export { PR };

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

/**
 * A real runner in memory, and the harness under it: its record (`h.s.job`), its ports' log; and
 * the PR's branch as its GitHub has it (`github.head`), which a branch move updates, leased on the
 * head it expects.
 */
export interface Real {
  readonly h: ReturnType<typeof harness>;
  readonly runner: Effect.Success<ReturnType<typeof JR.make>>;
  readonly github: { head: string };
}

/** The commit a Publisher in `toDone` reports it created. */
export const CREATED = "c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0";
/** The head someone pushed to the PR's branch, in `toDone`'s `published: "headMoved"`. */
export const PUSHED = "d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0";
/** Why a Publisher in `toDone` rejected the output. */
export const REJECTED = "the job's result changes a file outside the PR's";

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
      const github = { head: PR.headSha };
      const program = (job: R.Job) => programs.get(job.request.requesterId);
      const ports: JR.Ports = {
        ...h.ports,
        github: {
          ...h.ports.github,
          updateBranch: (intent) =>
            Effect.sync(() => {
              if (github.head !== intent.expectedOld) return JR.DidNot();
              github.head = intent.newSha;
              return JR.Did();
            }),
          branchSha: () => Effect.sync(() => JR.Did(github.head)),
        },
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
        real.set(key, { h, runner, github });
        return runner;
      });
    }),
  );
  return { ...w, real, programs, last: () => [...real.values()].at(-1) as Real };
};

/** The phase the runner's job is in. */
const phaseOf = (real: Real) => {
  const job = real.h.s.job;
  if (job === undefined) throw new Error("no job");
  return job.phase;
};
/** Whether the runner holds the job's result. */
const ended = (real: Real) => "result" in phaseOf(real);
/** The first attempt's container of the phase the job is in. */
const callerOf = (real: Real) => {
  const p = phaseOf(real);
  if (!("run" in p)) throw new Error(`no container in ${p._tag}`);
  return { attempt: 1, run: p.run };
};
/** The runner's alarm, on the ticks that move it on, until the job has its result. */
const ticked = (real: Real) =>
  Effect.gen(function* () {
    for (let i = 0; i < 10 && !ended(real); i++) {
      yield* TestClock.adjust(R.TICK_MS);
      yield* real.runner.alarm;
      yield* real.runner.settled;
    }
  });
/** What the runner tells of its first attempt, as a requester reads it (`result`). */
const told = (real: Real) => real.runner.result(1);

/** How `toDone`'s containers end their phases. */
export interface DoneAs {
  /**
   * A rebase's preparing Publisher: `conflict` (the default, as the Publisher answered before it
   * replayed), on to the JobBox; or `clean`, `CREATED` with no JobBox.
   */
  readonly prepared?: "conflict" | "clean";
  /**
   * How a created head ends: `moved` (the default), the branch moved to it, or for a stack layer
   * none moved; `rejected`, the publishing Publisher refusing the JobBox's output (`REJECTED`);
   * `headMoved`, the PR's branch pushed to (`PUSHED`) before the move, which GitHub refuses.
   */
  readonly published?: "moved" | "rejected" | "headMoved";
}

/**
 * Brings a job to a told result whatever its task, each container doing what the real one would,
 * GitHub the harness's: a rebase's preparing Publisher fetched, then its report (`as.prepared`);
 * the JobBox's spec taken, then its done, its files what its program hands back (`realRunners`'
 * `programs`), done or failed (`Unfinished`) as the program says; a fix's or a rebase's publishing
 * Publisher fetched, then its report, `CREATED` or `REJECTED`; then the branch's move
 * (`as.published`), on the test's clock (`TestClock`). Then the result, as a requester reads it.
 */
export const toDone = (real: Real, as: DoneAs = {}) =>
  Effect.gen(function* () {
    const published = as.published ?? "moved";
    for (let step = 0; step < 6 && !ended(real); step++) {
      const p = phaseOf(real);
      if (p._tag === "Moving") break;
      const c = callerOf(real);
      if (p._tag === "Preparing" || p._tag === "Publishing") {
        yield* real.runner.publisherFetched(c.attempt, c.run);
        const clean = p._tag === "Publishing" || as.prepared === "clean";
        if (clean && published === "headMoved") real.github.head = PUSHED;
        if (p._tag === "Preparing")
          yield* real.runner.prepared(
            c.attempt,
            c.run,
            clean ? { _tag: "Clean", created: CREATED } : { _tag: "Conflict" },
          );
        else
          yield* real.runner.published(
            c.attempt,
            c.run,
            published === "rejected"
              ? { _tag: "Rejected", reason: REJECTED }
              : { _tag: "Created", created: CREATED },
          );
      } else {
        yield* real.runner.spec(c);
        yield* real.runner.done(c);
      }
      yield* real.runner.settled;
    }
    yield* ticked(real);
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
    const c = callerOf(real);
    if (phaseOf(real)._tag === "Preparing") yield* real.runner.publisherFetched(c.attempt, c.run);
    else yield* real.runner.spec(c);
    yield* real.runner.settled;
    yield* ticked(real);
    return yield* told(real);
  });
