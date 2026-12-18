// How a requester reaches its jobs' runners: its front, built once with the requester's tag, which
// no call can name.
//
// Each job's runner is an object of its own, named by the job's key (`J.keyOf`): the requester's
// tag, the installation, the repository and the requester's own id. A requester names a job by the
// last three alone; the front puts its own tag beside them, and a request's tag is the front's too.
// So a requester reaches its own jobs only: another's are under keys it cannot make, and what it is
// told of them is what it is told of a job never begun (`None`, no status), by any argument.
//
// The runners are found by key (`Runners`): on the platform, the runner's object namespace, bound
// to the one Worker that hosts the requesters; here, in memory (`memory`), for their tests.
import * as Effect from "effect/Effect";
import * as JR from "./JobRunner.ts";
import * as J from "./job.ts";
import type * as R from "./runner.ts";

/** A job's state as its runner tells it: the attempt, its request's digest, and its state. */
export interface Status {
  readonly attempt: number;
  readonly digest: string;
  readonly state: R.State;
}

/** The calls a requester makes of one job's runner, each failing with `E` when it is not reached. */
export interface RunnerApi<E = never> {
  readonly start: (input: unknown) => Effect.Effect<R.Reply, JR.InvalidRequest | E>;
  readonly status: Effect.Effect<Status | undefined, E>;
  readonly cancel: (digest: string) => Effect.Effect<void, E>;
  readonly ack: (attempt: number) => Effect.Effect<void, E>;
  readonly result: (attempt: number) => Effect.Effect<JR.Told, JR.DeliveryUnreadable | E>;
}

/** The runners, each found by its job's key. */
export type Runners<E = never> = (key: string) => Effect.Effect<RunnerApi<E>, E>;

/** A job as its requester names it: who it is, but for the requester, which the front binds. */
export interface JobOf {
  readonly installationId: number;
  readonly repoId: number;
  readonly requesterId: string;
}

/** One requester's way to its jobs' runners. */
export interface Front<E = never> {
  /** The requester this front is bound to. */
  readonly tag: string;
  readonly start: (
    request: Omit<J.Request, "requesterTag">,
  ) => Effect.Effect<R.Reply, JR.InvalidRequest | E>;
  readonly status: (job: JobOf) => Effect.Effect<Status | undefined, E>;
  readonly cancel: (job: JobOf, digest: string) => Effect.Effect<void, E>;
  readonly ack: (job: JobOf, attempt: number) => Effect.Effect<void, E>;
  readonly result: (
    job: JobOf,
    attempt: number,
  ) => Effect.Effect<JR.Told, JR.DeliveryUnreadable | E>;
}

const NONE: JR.Told = { _tag: "None" };

/** The front of the requester `tag`, over `runners`. */
export const make = <E>(tag: string, runners: Runners<E>): Front<E> => {
  if (!J.isText(tag, J.TAG_MAX)) throw new Error("a requester's tag is a text within TAG_MAX");
  /** The bound requester's job named by `job`: its three ids read, and nothing else of it. */
  const whoOf = (job: JobOf) => ({
    requesterTag: tag,
    installationId: job.installationId,
    repoId: job.repoId,
    requesterId: job.requesterId,
  });
  /** That job's runner; none for ids no job can have, which reach no runner at all. */
  const runnerOf = (job: JobOf) => {
    const who = whoOf(job);
    return J.isWho(who)
      ? Effect.flatMap(J.keyOf(who), runners)
      : Effect.succeed<RunnerApi<E> | undefined>(undefined);
  };
  return {
    tag,
    start: (request) =>
      Effect.gen(function* () {
        const runner = yield* runnerOf(request);
        if (runner === undefined) return yield* new JR.InvalidRequest({ reason: "who asked" });
        return yield* runner.start({ ...request, requesterTag: tag });
      }),
    status: (job) =>
      Effect.flatMap(runnerOf(job), (r) => (r === undefined ? Effect.undefined : r.status)),
    cancel: (job, digest) =>
      Effect.flatMap(runnerOf(job), (r) => (r === undefined ? Effect.void : r.cancel(digest))),
    ack: (job, attempt) =>
      Effect.flatMap(runnerOf(job), (r) => (r === undefined ? Effect.void : r.ack(attempt))),
    result: (job, attempt) =>
      Effect.flatMap(runnerOf(job), (r) =>
        r === undefined ? Effect.succeed(NONE) : r.result(attempt),
      ),
  };
};

/**
 * Runners in memory, one for each key, made by `make` on its first use and kept: as the
 * platform's namespace finds a job's object by its key. For the requesters' tests.
 */
export const memory = <E>(make: (key: string) => Effect.Effect<RunnerApi<E>, E>) => {
  const made = new Map<string, RunnerApi<E>>();
  const runners: Runners<E> = (key) =>
    Effect.suspend(() => {
      const had = made.get(key);
      if (had !== undefined) return Effect.succeed(had);
      return Effect.tap(make(key), (r) => Effect.sync(() => made.set(key, r)));
    });
  return { runners, keys: () => [...made.keys()] };
};
