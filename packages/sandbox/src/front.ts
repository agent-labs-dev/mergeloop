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
// to the one Worker that hosts the requesters; for their tests, in memory
// (`@mergeloop/sandbox/testing`'s `memoryRunners`).
import * as Effect from "effect/Effect";
import type * as D from "./delivered.ts";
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
  readonly requesterTag?: never;
}

/** The name of the job `who` is, for its requester's front: its ids, and not its requester. */
export const jobOf = (who: D.Who): JobOf => ({
  installationId: who.installationId,
  repoId: who.repoId,
  requesterId: who.requesterId,
});

/** One kind of request without its requester: the front binds it. */
type Without<Q> = Q extends unknown
  ? Omit<Q, "requesterTag"> & { readonly requesterTag?: never }
  : never;

/** A request as a requester hands it to its front: any kind of request, without its requester. */
export type Asked = Without<J.Request>;

/** One requester's way to its jobs' runners. */
export interface Front<E = never> {
  /** The requester this front is bound to. */
  readonly tag: string;
  readonly start: (request: Asked) => Effect.Effect<R.Reply, JR.InvalidRequest | E>;
  readonly status: (job: JobOf) => Effect.Effect<Status | undefined, E>;
  readonly cancel: (job: JobOf, digest: string) => Effect.Effect<void, E>;
  readonly ack: (job: JobOf, attempt: number) => Effect.Effect<void, E>;
  readonly result: (
    job: JobOf,
    attempt: number,
  ) => Effect.Effect<JR.Told, JR.DeliveryUnreadable | E>;
}

const NONE: JR.Told = { _tag: "None" };

/**
 * A value read once, as plain data: what JSON keeps of it, each field read one time, nothing of
 * its prototype, no getter or `toJSON` left to answer again. None for what is not an object.
 */
const once = (u: unknown): Record<string, unknown> | undefined => {
  try {
    const plain: unknown = JSON.parse(JSON.stringify(u) ?? "null");
    return typeof plain === "object" && plain !== null && !Array.isArray(plain)
      ? (plain as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The front of the requester `tag`, over `runners`. Every call is answered from one plain value
 * of what it was given, read once: the job's key, what the runner is handed and what it stores all
 * come from it. A name that is not a job's, or ids no job can have, reach no runner, and are told
 * what a job never begun is told: there is no object of theirs to reach, so none can fail to be.
 */
export const make = <E>(tag: string, runners: Runners<E>): Front<E> => {
  if (!J.isText(tag, J.TAG_MAX)) throw new Error("a requester's tag is a text within TAG_MAX");
  /** The bound requester's who of `u`, read once; none when it is not one a job can have. */
  const whoOf = (u: unknown) => {
    const plain = once(u);
    const who = {
      requesterTag: tag,
      installationId: plain?.installationId,
      repoId: plain?.repoId,
      requesterId: plain?.requesterId,
    };
    return J.isWho(who) ? who : undefined;
  };
  /** The runner of the job `job` names; none for a name no job can have. */
  const runnerOf = (job: unknown) =>
    Effect.suspend(() => {
      const who = whoOf(job);
      return who === undefined
        ? Effect.succeed<RunnerApi<E> | undefined>(undefined)
        : Effect.flatMap(J.keyOf(who), runners);
    });
  return {
    tag,
    start: (request) =>
      Effect.gen(function* () {
        // One decoded value, the front's tag set on it: the key and the runner's input are it.
        const decoded = J.decodeRequest({ ...once(request), requesterTag: tag });
        if (decoded._tag === "Invalid")
          return yield* new JR.InvalidRequest({ reason: decoded.reason });
        const runner = yield* runnerOf(decoded.request);
        if (runner === undefined) return yield* new JR.InvalidRequest({ reason: "who asked" });
        return yield* runner.start(decoded.request);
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
