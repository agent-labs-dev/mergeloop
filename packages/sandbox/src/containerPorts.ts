// The runner's containers (`JobRunner.ts`'s `Containers` port), over a handle for each image: the
// JobBox's and the Publisher's. The two may be views of one container (one object's: either image
// is started in it) or two containers (two objects'); each handle says which container it views.
// The port is right for either: one container a job at a time.
//
// The port reads, judges and destroys containers, not handles: one container is read once (through
// each handle that views it, taken together), judged once, and destroyed once. What runs in it is
// nothing; one of the job's runs, labelled `<attempt>/<run>`, in one of the two images; or
// something not ours to name (unlabelled, or an image the port does not start). It acts on a
// container only as what runs there is read just before it acts.
//
// The box's row keeps the run each handle was last asked to start (and which try of that start it
// is), and the latest run destroyed. It is changed only by one update under the rows' lock: read,
// decide and write in one step. What is destroyed only moves forward.
//
// A run's container, as it is started (one start at a time; a destroy is never kept waiting):
// - The record must still be on that run, in a phase that runs that container, not ending; else
//   nothing is asked of the platform, and the start did not happen.
// - While the platform's start of an earlier try is still in flight, nothing is asked; unknown.
// - The run's container running as this run is a start issued again (after an eviction): its
//   intercepts are registered again and its timer set, if the row has the run and it is not
//   destroyed, before the timer as after the registrations.
// - Any other container running (a run superseded, as the record is on this one; or one not ours)
//   is destroyed, the record read again and the container read again just before: one running as
//   this run never is. The answer is unknown: the next try finds the containers clear.
// - In one update, a run already destroyed (or one before it) is refused; else its handle's run is
//   written, with this try's number. Its intercepts are registered, one per host its rows name,
//   each with the run's props, only with nothing running. Destroyed by then, nothing is started.
// - The platform's start runs in flight, the port's own: a caller that gives up on it interrupts
//   it, and one that will not yield stays in flight (no later start goes on beside it). When it
//   ends, as started or given up on, its own fiber reads the record and the row: its run
//   destroyed, or no longer the record's, what it started is destroyed, whoever waits on it.
// - What runs is read back before anything more: not this run's (a wrong image, unlabelled, one
//   of another run come up as the platform's start did nothing), it is destroyed, and the answer
//   is unknown. Destroyed meanwhile, what was started is destroyed, before its timer and after.
//
// What each answers:
// - `start`: the platform refused it before it ran (no instance, rate limited), the run is
//   destroyed, or the record has moved on: `DidNot`. Any other failure: `Unknown`, as the
//   container may run.
// - `stop`: a container running as the run is signalled; `Did`.
// - `destroy`, `destroyAttempt`: the run (or the attempt's every run) is written destroyed, then
//   each container running as one of them is destroyed, read just before; and one running with no
//   run's label at all, when the row has the run asked about as the last started on it. Never one
//   running as another run. Every container is tried; `Did`, or `Unknown` if any failed. With the
//   row unwritable, `Unknown`: `destroyAttempt` destroys every container, as one no one tracks is
//   worse than a job ended.
// - `status`: whether a container is running as the run, asked of the handles every time; given a
//   timeout, one found running gets its timer again.
// - A refusal the platform reports after a start marks that try of the run in the row, and only
//   that try: what the runner may hear of it later. Nothing the port answers is read from it.
// Every other failure is `Unknown`: the runner asks again.
import { Register } from "@mergeloop/gate";
import * as Deferred from "effect/Deferred";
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
 * What runs on a handle's container, as that handle sees it: nothing; its own image labelled as
 * one of the job's runs; or something it cannot name as ours: unlabelled, an image the port does
 * not start, or, on a container both handles view, the other handle's image.
 */
export type Running =
  | { readonly _tag: "None" }
  | { readonly _tag: "Run"; readonly label: string }
  | { readonly _tag: "Other" };

export const NONE: Running = { _tag: "None" };
export const OTHER: Running = { _tag: "Other" };
export const runningAs = (label: string): Running => ({ _tag: "Run", label });

/**
 * One image's view of a container, as its builder controls it. What the port relies on, and what
 * the builder must supply:
 * - `container` names the container it is a view of: equal for the two handles of a container
 *   both images are started in, different for two containers.
 * - `running` reads what runs (inspecting the container): `Run` only for this handle's image
 *   labelled as a run; `Other` for anything else running; `None` only when nothing runs.
 * - `start(label, refused)` starts the image labelled `label`, with the internet off, the
 *   environment carrying no secret, the instance size of its image, and its entrypoint's own
 *   timeout. It ends in bounded time: the platform's own retries are seconds. One that does not
 *   end stays the port's start in flight, and no later start goes on until it does; nothing but
 *   the object's eviction ends it. Its waits between tries are interruptible; the platform's call
 *   itself, which cannot be taken back once sent, is not, and has a hard bound of its own: wrapped
 *   interruptibly, the port's check after the start would run before the container comes up. The
 *   platform's refusals before it ran are returned as `Started` values, never thrown, as a thrown
 *   error loses its tag across an object's call. A refusal the platform reports only later (its
 *   monitor) calls `refused`, once. While any image runs, the platform's start does nothing.
 * - `destroy` destroys what runs on the container; on a shared one, whichever image.
 * - `intercept` registers the host's intercept for its own scheme (plain or TLS), to the gate,
 *   handed the registration's props; never one catch-all intercept.
 * - `running`, `intercept` and `setInactivityTimeout` are interruptible: a bound on a start or a
 *   wake fires only on a wait that yields to it. A wake waits its turn behind a start, so it may
 *   take twice the bound.
 * - Any failure is returned as the effect's failure: the port answers it `Unknown`.
 */
export interface Handle {
  readonly container: string;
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
  /** Told of a refusal the platform reports later, once it has marked the row: its own try's. */
  readonly refused?: (run: Run) => Effect.Effect<void>;
}

/** The port, and what runs one at a time with its starts. */
export interface Port extends JR.Containers {
  /**
   * `effect` run as a start is: never beside one, nor beside a platform start still in flight
   * whose caller gave up on it. Waiting for that is interruptible, so a caller's bound still ends it.
   */
  readonly exclusive: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

const SIGTERM = 15;
export const CONTAINERS: ReadonlyArray<R.Container> = ["jobbox", "publisher"];

/** The label of a run's container: its nonce. */
export const labelOf = (run: Run) => `${run.attempt}/${run.run}`;

/** The run a label names, if it names one. */
export const runOfLabel = (label: string): Run | undefined => {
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

/** Whether `running`, as one handle sees it, is labelled as `run`. */
export const runs = (running: Running, run: Run) =>
  running._tag === "Run" && running.label === labelOf(run);

/** Whether the record is still on run `c`, in a phase that runs its container, not ending. */
export const current = (job: R.Job | undefined, c: Run & { readonly container: R.Container }) => {
  const p = job?.phase;
  if (job === undefined || job.attempt !== c.attempt || p === undefined) return false;
  if (p._tag !== "Preparing" && p._tag !== "Running" && p._tag !== "Publishing") return false;
  return R.CONTAINER[p._tag] === c.container && p.run === c.run && p.ending === undefined;
};

/** What runs in a container, read through every handle that views it. */
type Seen =
  | { readonly _tag: "None" }
  | { readonly _tag: "Other" }
  | { readonly _tag: "Run"; readonly image: R.Container; readonly label: string };

/** The runner's containers port. */
export const make = (deps: Deps): Port => {
  /** Any failure of the call as nothing known. */
  const known = <D, N>(e: Effect.Effect<JR.Answer<D, N>, unknown>) =>
    Effect.catchCause(e, () => Effect.succeed(JR.Unknown as JR.Answer<D, N>));
  const row = Effect.map(deps.row.get, (r) => r ?? {});
  /** One start at a time. */
  const starting = Semaphore.makeUnsafe(1);
  /** The platform's start in flight, if any: the port's own, until it ends, then `ended` done. */
  let inFlight: { readonly ended: Deferred.Deferred<void> } | undefined;
  /** Until no platform start is in flight; interruptible. */
  const noneInFlight = Effect.whileLoop({
    while: () => inFlight !== undefined,
    body: () =>
      Effect.suspend(() => (inFlight === undefined ? Effect.void : Deferred.await(inFlight.ended))),
    step: () => {},
  });

  /** The containers: each the images whose handles view it. */
  const boxes: ReadonlyArray<ReadonlyArray<R.Container>> = (() => {
    const by = new Map<string, Array<R.Container>>();
    for (const k of CONTAINERS) {
      const id = deps.handles[k].container;
      by.set(id, [...(by.get(id) ?? []), k]);
    }
    return [...by.values()];
  })();
  const boxOf = (k: R.Container) => boxes.find((b) => b.includes(k)) as ReadonlyArray<R.Container>;

  /** What runs in the container `box`, read through each of its handles. */
  const read = (box: ReadonlyArray<R.Container>) =>
    Effect.gen(function* () {
      let other = false;
      for (const k of box) {
        const v = yield* deps.handles[k].running;
        if (v._tag === "Run") return { _tag: "Run", image: k, label: v.label } as Seen;
        if (v._tag === "Other") other = true;
      }
      return (other ? { _tag: "Other" } : { _tag: "None" }) as Seen;
    });
  /** Whether `seen` is `run` running, or running with no run's label: never another run's. */
  const startedAs = (seen: Seen, run: Run, image: R.Container) =>
    seen._tag === "Other" ||
    (seen._tag === "Run" && (runOfLabel(seen.label) === undefined || isRun(seen, run, image)));
  /** Whether `seen` is `run` running, in `image` when it is named. */
  const isRun = (seen: Seen, run: Run, image?: R.Container) =>
    seen._tag === "Run" &&
    seen.label === labelOf(run) &&
    (image === undefined || seen.image === image);
  /** The container `box` destroyed, through the first of its handles. */
  const destroyBox = (box: ReadonlyArray<R.Container>) =>
    deps.handles[box[0] as R.Container].destroy;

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
   * `run` written destroyed, then each container running as a run `asked` names destroyed, read
   * just before; and one running with no run's label, when the row has a run `asked` names as the
   * last started on it. Never a container running as another run. Every container is tried.
   */
  const destroying = (run: Run, asked: (labelled: Run) => boolean, everyUnwritten: boolean) =>
    Effect.gen(function* () {
      const written = yield* Effect.exit(
        deps.row.update((r) => [{ ...r, destroyed: later(r.destroyed, run) }, undefined] as const),
      );
      if (written._tag === "Failure" && everyUnwritten) {
        // No one could track a container left: every one goes.
        // Each container's destroy tried, whatever the one before it did.
        yield* Effect.forEach(boxes, (b) => Effect.exit(destroyBox(b)), { discard: true });
        return JR.Unknown as JR.Answer<undefined, undefined>;
      }
      let failed = written._tag === "Failure";
      for (const box of boxes) {
        const tried = yield* Effect.exit(
          Effect.gen(function* () {
            const seen = yield* read(box);
            const labelled = seen._tag === "Run" ? runOfLabel(seen.label) : undefined;
            if (labelled !== undefined) {
              if (asked(labelled)) yield* destroyBox(box);
              return;
            }
            if (seen._tag === "None" || written._tag === "Failure") return;
            // Running with no run's label: this run's, if the row has it as the last started here,
            // the row read after the container: a start writes its run before it asks the platform.
            const now = yield* row;
            const held = box
              .map((k) => now.runs?.[k])
              .filter((h): h is Held => h !== undefined)
              .reduce<Held | undefined>(
                (a, h) => (a === undefined || atOrBefore(a, h) ? h : a),
                undefined,
              );
            if (held !== undefined && asked(held)) yield* destroyBox(box);
          }),
        );
        if (tried._tag === "Failure") failed = true;
      }
      return failed ? (JR.Unknown as JR.Answer<undefined, undefined>) : JR.Did();
    });

  return {
    // Begun only with no platform start in flight, and none begun beside it.
    exclusive: <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        for (;;) {
          yield* noneInFlight;
          const ran = yield* starting.withPermits(1)(
            Effect.suspend(() =>
              inFlight === undefined
                ? Effect.map(effect, (a) => ({ a }))
                : Effect.succeed(undefined),
            ),
          );
          if (ran !== undefined) return ran.a;
        }
      }),
    start: (c) =>
      known(
        starting.withPermits(1)(
          Effect.gen(function* () {
            const job = yield* deps.job;
            if (job === undefined || !current(job, c)) return JR.DidNot();
            // An earlier try's start still in flight: nothing goes on beside it.
            if (inFlight !== undefined) return JR.Unknown;
            const handle = deps.handles[c.container];
            const mine = boxOf(c.container);
            const gone = Effect.map(row, (r) => destroyed(r, c));
            if (isRun(yield* read(mine), c, c.container)) {
              // Issued again of its container running: its props refreshed, if still its own.
              const r = yield* row;
              if (!same(r.runs?.[c.container], c) || destroyed(r, c)) return JR.Unknown;
              yield* intercepted(handle, c, job);
              if (yield* gone) return JR.Unknown;
              yield* handle.setInactivityTimeout(c.inactivityTimeoutMs);
              return JR.Did();
            }
            // Anything else running is no run the record is on: destroyed, and tried again.
            // Every container tried, whatever the one before it did.
            let left = false;
            for (const box of boxes) {
              const tried = yield* Effect.exit(
                Effect.gen(function* () {
                  const seen = yield* read(box);
                  if (seen._tag === "None") return "clear" as const;
                  // Read again just before: the record still on this run, the container not its.
                  if (!current(yield* deps.job, c)) return "moved" as const;
                  const again = yield* read(box);
                  // Defence in depth: nothing running now is nothing to destroy.
                  if (again._tag === "None" || isRun(again, c, c.container)) return "left" as const;
                  yield* destroyBox(box);
                  return "left" as const;
                }),
              );
              if (tried._tag === "Success" && tried.value === "moved") return JR.DidNot();
              if (tried._tag === "Failure" || tried.value === "left") left = true;
            }
            if (left) return JR.Unknown;
            const tried = yield* deps.row.update((r) => {
              if (destroyed(r, c)) return [r, undefined];
              const was = r.runs?.[c.container];
              const n = same(was, c) && was !== undefined ? was.try + 1 : 1;
              const held: Held = { attempt: c.attempt, run: c.run, try: n };
              return [{ ...r, runs: { ...r.runs, [c.container]: held } }, n];
            });
            if (tried === undefined) return JR.DidNot();
            yield* intercepted(handle, c, job);
            // Destroyed while its intercepts were registered: nothing is started.
            if (yield* gone) return JR.DidNot();
            // A refusal the platform reports later marks this try alone, then tells the runner. One
            // cut between the two (an eviction, a failure) is told no one: the mark is seen again,
            // and the run's boot deadline bounds how long it goes unnoticed, as after an eviction.
            const refused = () =>
              Effect.catchCause(
                Effect.flatMap(
                  deps.row.update((r) => {
                    const held = r.runs?.[c.container];
                    if (held === undefined || !same(held, c) || held.try !== tried || held.refused)
                      return [r, false];
                    return [
                      { ...r, runs: { ...r.runs, [c.container]: { ...held, refused: true } } },
                      true,
                    ];
                  }),
                  (marked) =>
                    marked && deps.refused !== undefined
                      ? deps.refused({ attempt: c.attempt, run: c.run })
                      : Effect.void,
                ),
                () => Effect.void,
              );
            // The platform's start, in flight as the port's own. Ended as started or given up on,
            // its own fiber destroys what it started if its run is destroyed or no longer the
            // record's: uninterruptibly, as one given up on may still have started it.
            const over = Effect.gen(function* () {
              // Read under the rows' lock: a destroy writes before it reads the containers.
              const ended = yield* deps.row.update((r) => [r, destroyed(r, c)] as const);
              if (!ended && current(yield* deps.job, c)) return false;
              if (startedAs(yield* read(mine), c, c.container)) yield* destroyBox(mine);
              return true;
            });
            // Marked in flight, forked and observed in one step; the mark goes when the fiber ends
            // by any exit, even one before its first turn. A caller that gives up interrupts it.
            const started = yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const token = { ended: Deferred.makeUnsafe<void>() };
                inFlight = token;
                const flight = yield* Effect.forkDetach(
                  Effect.uninterruptibleMask((inner) =>
                    Effect.gen(function* () {
                      const started = yield* Effect.exit(inner(handle.start(labelOf(c), refused)));
                      if (started._tag === "Success" && started.value !== "started")
                        return started.value;
                      const gone = yield* over;
                      if (started._tag === "Failure") return yield* Effect.failCause(started.cause);
                      return gone ? ("gone" as const) : started.value;
                    }),
                  ),
                );
                flight.addObserver(() => {
                  if (inFlight === token) inFlight = undefined;
                  Deferred.doneUnsafe(token.ended, Effect.void);
                });
                return yield* restore(Fiber.join(flight)).pipe(
                  Effect.onInterrupt(() => Effect.sync(() => flight.interruptUnsafe())),
                );
              }),
            );
            if (started !== "started") return JR.DidNot();
            // Read back before anything more: what runs must be this run's.
            const back = yield* read(mine);
            if (!isRun(back, c, c.container)) {
              if (back._tag !== "None") yield* destroyBox(mine);
              return JR.Unknown;
            }
            // Destroyed while it started: what it started never comes up.
            if (yield* gone) {
              yield* destroyBox(mine);
              return JR.DidNot();
            }
            yield* handle.setInactivityTimeout(c.inactivityTimeoutMs);
            if (yield* gone) {
              yield* destroyBox(mine);
              return JR.DidNot();
            }
            return JR.Did();
          }),
        ),
      ),
    stop: (attempt, run) =>
      known(
        Effect.gen(function* () {
          // Every container tried, whatever the one before it did.
          let failed = false;
          for (const box of boxes) {
            const tried = yield* Effect.exit(
              Effect.gen(function* () {
                const seen = yield* read(box);
                if (seen._tag === "Run" && isRun(seen, { attempt, run }))
                  yield* deps.handles[seen.image].signal(SIGTERM);
              }),
            );
            if (tried._tag === "Failure") failed = true;
          }
          return failed ? (JR.Unknown as JR.Answer<undefined, never>) : JR.Did();
        }),
      ),
    status: (attempt, run, inactivityTimeoutMs) =>
      known(
        Effect.gen(function* () {
          for (const box of boxes) {
            const seen = yield* read(box);
            if (seen._tag !== "Run" || !isRun(seen, { attempt, run })) continue;
            if (inactivityTimeoutMs !== undefined)
              yield* deps.handles[seen.image].setInactivityTimeout(inactivityTimeoutMs);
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
