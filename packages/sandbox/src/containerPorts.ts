// The runner's containers (`JobRunner.ts`'s `Containers` port), over a handle for each image: the
// JobBox's and the Publisher's. The two may be one container (one object's: two views of it, each
// starting its own image) or two (two objects'). The port is right for either: one container a job
// at a time, across both.
//
// What a container is, the port reads from the handle at the moment it acts on it: nothing
// running; running labelled as one of this job's runs (`<attempt>/<run>`); or running but not as
// any run of ours (unlabelled, or, seen from one handle of a shared container, the other image).
// It acts on a container only when what runs there is labelled as the run it was asked about.
//
// The box's row keeps the run each handle was last asked to start (and which try of that start it
// is), and the latest run destroyed. It is changed only by one update under the rows' lock: read,
// decide and write in one step. What is destroyed only moves forward.
//
// A run's container, as it is started (one start at a time; a destroy is never kept waiting):
// - The record must still be on that run, in a phase that runs that container, not ending; else
//   nothing is asked of the platform, and the start did not happen.
// - A container running on the run's handle labelled as this run is a start issued again (after
//   an eviction): its intercepts are registered again and its timer set, if the row has the run
//   and it is not destroyed.
// - Any other container running, on either handle (a run superseded, as the record is on this
//   one; or one not of ours), is destroyed, and the answer is unknown: the next try finds the
//   handles clear. A container labelled as the record's live run is never one of these.
// - In one update, a run already destroyed (or one before it) is refused; else its handle's run is
//   written, with this try's number. Its intercepts are registered, one per host its rows name,
//   each with the run's props, only with nothing running. Destroyed by then, nothing is started.
//   It is started, labelled as the run. Destroyed meanwhile, what was started is destroyed before
//   anything more is asked; its inactivity timer is set, and checked again after; and the
//   container running must read back as this run's, as the platform's start does nothing while
//   any image runs.
//
// What each answers:
// - `start`: the platform refused it before it ran (no instance, rate limited), the run is
//   destroyed, or the record has moved on: `DidNot`. Any other failure: `Unknown`, as the
//   container may run.
// - `stop`: a container labelled as the run is signalled; `Did`.
// - `destroy`, `destroyAttempt`: the run (or the attempt's every run) is written destroyed, then
//   each container labelled as one of them is destroyed, as read just before; `Did`. With the row
//   unwritable, the answer is `Unknown`: `destroy` still destroys a container labelled as its run,
//   and `destroyAttempt` destroys every container, as one no one tracks is worse than a job ended.
// - `status`: whether a container labelled as the run is running, asked of the handles every time;
//   given a timeout, one found running gets its timer again.
// - A refusal the platform reports after a start marks that try of the run in the row, and only
//   that try: what the runner may hear of it later. Nothing the port answers is read from it.
// Every other failure is `Unknown`: the runner asks again.
import { Register } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as C from "./custody.ts";
import * as JR from "./JobRunner.ts";
import * as J from "./job.ts";
import * as R from "./runner.ts";

/** What a start answered: the platform's refusals before the container ran, returned as values. */
export type Started = "started" | "noInstance" | "rateLimited";

/**
 * What runs on a handle's container: nothing; a container labelled as one of the job's runs; or
 * one running that is not ours to name: unlabelled, of an image the port does not start, or (on a
 * container both handles share) the other handle's image.
 */
export type Running =
  | { readonly _tag: "None" }
  | { readonly _tag: "Run"; readonly label: string }
  | { readonly _tag: "Other" };

export const NONE: Running = { _tag: "None" };
export const OTHER: Running = { _tag: "Other" };
export const runningAs = (label: string): Running => ({ _tag: "Run", label });

/**
 * One image's container, as its builder controls it. What the port relies on, and what the
 * builder must supply:
 * - `running` reads what runs on the container (inspecting it): `Run` only for this handle's
 *   image labelled as a run; `Other` for anything else running, the other handle's image on a
 *   shared container among it; `None` only when nothing runs.
 * - `start(label, refused)` starts the image labelled `label`, with the internet off, the
 *   environment carrying no secret, the instance size of its image, and its entrypoint's own
 *   timeout. The platform's refusals before it ran are returned as `Started` values, never thrown,
 *   as a thrown error loses its tag across an object's call. A refusal the platform reports only
 *   later (its monitor) calls `refused`, once. While any image runs, the platform's start does
 *   nothing: the port reads back what runs.
 * - `destroy` destroys what runs on the container; on a shared container, whichever image.
 * - `intercept` registers the host's intercept for its own scheme (plain or TLS), to the gate,
 *   handed the registration's props; never one catch-all intercept.
 * - Any failure is returned as the effect's failure: the port answers it `Unknown`.
 */
export interface Handle {
  readonly running: Effect.Effect<Running, unknown>;
  readonly start: (
    label: string,
    refused: () => Effect.Effect<void>,
  ) => Effect.Effect<Started, unknown>;
  readonly signal: (signo: number) => Effect.Effect<void, unknown>;
  readonly destroy: Effect.Effect<void, unknown>;
  readonly setInactivityTimeout: (ms: number) => Effect.Effect<void, unknown>;
  /** Sends the container's requests for `r.host` to the gate, handed `r.props` with each. */
  readonly intercept: (r: Register.Registration) => Effect.Effect<void, unknown>;
}

/** A run of the job: its attempt and its number. */
interface Run {
  readonly attempt: number;
  readonly run: number;
}

/**
 * A handle's run, and which try of its start this is. `refused`: the platform reported, after that
 * try's start, that it never ran.
 */
export interface Held extends Run {
  readonly try: number;
  readonly refused?: true;
}

/** The box's row: each handle's run, and the latest run destroyed. */
export interface Row {
  readonly runs?: Partial<Readonly<Record<R.Container, Held>>>;
  readonly destroyed?: Run;
}

export interface Deps {
  readonly handles: Readonly<Record<R.Container, Handle>>;
  /** The record the object holds, if any: a run's props are read from it. */
  readonly job: Effect.Effect<R.Job | undefined>;
  readonly row: {
    readonly get: Effect.Effect<Row | undefined>;
    /** `f` over the row, its row written and its answer given, in one step under the lock. */
    readonly update: <A>(f: (row: Row) => readonly [Row, A]) => Effect.Effect<A>;
  };
}

/** The port, and what runs one at a time with its starts. */
export interface Port extends JR.Containers {
  /** `effect` run as a start is: never beside one. */
  readonly exclusive: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

const SIGTERM = 15;
export const CONTAINERS: ReadonlyArray<R.Container> = ["jobbox", "publisher"];

/** The label of a run's container: its nonce. */
export const labelOf = (run: Run) => `${run.attempt}/${run.run}`;

/** The run a label names, if it names one. */
const runOfLabel = (label: string): Run | undefined => {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(label);
  return m === null ? undefined : { attempt: Number(m[1]), run: Number(m[2]) };
};

/** Whether `a` is run `b`, or comes before it. */
const atOrBefore = (a: Run, b: Run) =>
  a.attempt < b.attempt || (a.attempt === b.attempt && a.run <= b.run);

const same = (a: Run | undefined, b: Run) => a?.attempt === b.attempt && a.run === b.run;

/** Whether `run` is the destroyed one, or before it. */
export const destroyed = (row: Row | undefined, run: Run) =>
  row?.destroyed !== undefined && atOrBefore(run, row.destroyed);

/** The later of the two. */
const later = (a: Run | undefined, b: Run): Run => (a !== undefined && atOrBefore(b, a) ? a : b);

/** Whether `running` is labelled as `run`. */
export const runs = (running: Running, run: Run) =>
  running._tag === "Run" && running.label === labelOf(run);

/** Whether the record is still on run `c`, in a phase that runs its container, not ending. */
export const current = (job: R.Job | undefined, c: Run & { readonly container: R.Container }) => {
  const p = job?.phase;
  if (job === undefined || job.attempt !== c.attempt || p === undefined) return false;
  if (p._tag !== "Preparing" && p._tag !== "Running" && p._tag !== "Publishing") return false;
  return R.CONTAINER[p._tag] === c.container && p.run === c.run && p.ending === undefined;
};

/** The runner's containers port. */
export const make = (deps: Deps): Port => {
  /** Any failure of the call as nothing known. */
  const known = <D, N>(e: Effect.Effect<JR.Answer<D, N>, unknown>) =>
    Effect.catchCause(e, () => Effect.succeed(JR.Unknown as JR.Answer<D, N>));
  const row = Effect.map(deps.row.get, (r) => r ?? {});
  /** One start at a time. */
  const starting = Semaphore.makeUnsafe(1);

  /** The run's intercepts registered on `handle`, each with the run's props for its host. */
  const intercepted = (
    handle: Handle,
    c: Extract<R.Command, { _tag: "StartContainer" }>,
    job: R.Job,
  ) =>
    Effect.gen(function* () {
      const { host: _, ...base } = C.propsOf(job, c, yield* J.keyOf(job.request));
      for (const r of Register.registrations(base)) yield* handle.intercept(r);
    });

  /**
   * `run` written destroyed, then each container labelled as a run `asked` names destroyed, its
   * label read just before. Never a container running as another run, but for `everyUnwritten`:
   * with the row unwritable, every container.
   */
  const destroying = (run: Run, asked: (labelled: Run) => boolean, everyUnwritten: boolean) =>
    Effect.gen(function* () {
      const written = yield* Effect.exit(
        deps.row.update((r) => [{ ...r, destroyed: later(r.destroyed, run) }, undefined]),
      );
      if (written._tag === "Failure" && everyUnwritten) {
        // No one could track a container left: every one goes.
        yield* Effect.forEach(CONTAINERS, (k) => Effect.ignore(deps.handles[k].destroy), {
          discard: true,
        });
        return JR.Unknown as JR.Answer<undefined, undefined>;
      }
      for (const k of CONTAINERS) {
        const handle = deps.handles[k];
        const running = yield* handle.running;
        const labelled = running._tag === "Run" ? runOfLabel(running.label) : undefined;
        if (labelled !== undefined && asked(labelled)) yield* handle.destroy;
      }
      return written._tag === "Failure"
        ? (JR.Unknown as JR.Answer<undefined, undefined>)
        : JR.Did();
    });

  return {
    exclusive: (effect) => starting.withPermits(1)(effect),
    start: (c) =>
      known(
        starting.withPermits(1)(
          Effect.gen(function* () {
            const job = yield* deps.job;
            if (job === undefined || !current(job, c)) return JR.DidNot();
            const handle = deps.handles[c.container];
            const views = yield* Effect.forEach(CONTAINERS, (k) => deps.handles[k].running);
            if (runs(views[CONTAINERS.indexOf(c.container)] as Running, c)) {
              // Issued again of its container running: its props refreshed, if still its own.
              const r = yield* row;
              if (!same(r.runs?.[c.container], c) || destroyed(r, c)) return JR.Unknown;
              yield* intercepted(handle, c, job);
              yield* handle.setInactivityTimeout(c.inactivityTimeoutMs);
              return JR.Did();
            }
            // Anything else running is no run the record is on: destroyed, and tried again.
            const leftovers = CONTAINERS.filter((_, i) => views[i]?._tag !== "None");
            if (leftovers.length > 0) {
              for (const k of leftovers) {
                const now = yield* deps.handles[k].running;
                if (now._tag !== "None" && !runs(now, c)) yield* deps.handles[k].destroy;
              }
              return JR.Unknown;
            }
            const tried = yield* deps.row.update((r) => {
              if (destroyed(r, c)) return [r, undefined];
              const was = r.runs?.[c.container];
              const n = same(was, c) && was !== undefined ? was.try + 1 : 1;
              const held: Held = { attempt: c.attempt, run: c.run, try: n };
              return [{ ...r, runs: { ...r.runs, [c.container]: held } }, n];
            });
            if (tried === undefined) return JR.DidNot();
            yield* intercepted(handle, c, job);
            const gone = Effect.map(row, (r) => destroyed(r, c));
            // Destroyed while its intercepts were registered: nothing is started.
            if (yield* gone) return JR.DidNot();
            // A refusal the platform reports later marks this try alone.
            const refused = () =>
              Effect.ignore(
                deps.row.update((r) => {
                  const held = r.runs?.[c.container];
                  if (held === undefined || !same(held, c) || held.try !== tried)
                    return [r, undefined];
                  return [
                    { ...r, runs: { ...r.runs, [c.container]: { ...held, refused: true } } },
                    undefined,
                  ];
                }),
              );
            // Waited on, not held: a start the platform never ends, even uninterruptibly, keeps no
            // later start waiting past the runner's bound. One it ends later is labelled as its
            // run, as the next start finds it.
            const started = yield* Fiber.join(
              yield* Effect.forkDetach(handle.start(labelOf(c), refused)),
            );
            if (started !== "started") return JR.DidNot();
            // Destroyed while it started: what it started never comes up.
            if (yield* gone) {
              yield* handle.destroy;
              return JR.DidNot();
            }
            yield* handle.setInactivityTimeout(c.inactivityTimeoutMs);
            if (yield* gone) {
              yield* handle.destroy;
              return JR.DidNot();
            }
            // The platform's start does nothing while any image runs: this run's, or unknown.
            return runs(yield* handle.running, c) ? JR.Did() : JR.Unknown;
          }),
        ),
      ),
    stop: (attempt, run) =>
      known(
        Effect.gen(function* () {
          for (const k of CONTAINERS) {
            const handle = deps.handles[k];
            if (runs(yield* handle.running, { attempt, run })) yield* handle.signal(SIGTERM);
          }
          return JR.Did();
        }),
      ),
    status: (attempt, run, inactivityTimeoutMs) =>
      known(
        Effect.gen(function* () {
          for (const k of CONTAINERS) {
            const handle = deps.handles[k];
            if (!runs(yield* handle.running, { attempt, run })) continue;
            if (inactivityTimeoutMs !== undefined)
              yield* handle.setInactivityTimeout(inactivityTimeoutMs);
            return JR.Did(true);
          }
          return JR.Did(false);
        }),
      ),
    destroy: (attempt, run) =>
      known(destroying({ attempt, run }, (labelled) => same(labelled, { attempt, run }), false)),
    destroyAttempt: (attempt) =>
      known(
        destroying(
          { attempt, run: Number.MAX_SAFE_INTEGER },
          (labelled) => labelled.attempt === attempt,
          true,
        ),
      ),
  };
};
