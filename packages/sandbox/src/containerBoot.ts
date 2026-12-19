// What the runner's object does with its box as it wakes (`containerPorts.ts`'s handles and row):
// when the record holds a live run, the box's row names that run on the handle of that phase's
// container, it was not destroyed, and the container running there is labelled as that run, the
// run's intercepts are registered again, with its props as a start of it would register them, and
// its inactivity timer set again. A redeploy serves intercepts the old code registered with the
// old props; registered again, they carry the new.
//
// It runs one at a time with the port's starts (`exclusive`), so no start's registrations and its
// are ever interleaved. What it reads of the record and the row it reads again after it has waited
// on the handle, before it registers, and before it sets the timer: a cancel or a destroy landing
// meanwhile, or the record going on to its next run, leaves the box alone from then. It is bounded
// as the port's calls are (`PORT_MS`): a handle that keeps it waiting past that is given up on, and
// the starts' turn let go, as unknown.
//
// It leaves the box alone otherwise: no live run (none, ending, stopping or past its deadline),
// the row naming another run on that handle or none, the run destroyed, or no container running
// labelled as that run. It never starts one.
//
// What it answers: registered again (`Did(true)`), left alone (`Did(false)`), or unknown: a step
// failed. Its caller asks again on `Unknown` (at the object's next alarm, say), and until a wake has
// answered `Did(true)` for a run, does not take that run's container to have its intercepts. What
// bounds the harm of a wake that keeps failing: a container is started with the internet off, so
// one whose intercepts are missing reaches nothing at all.
import { Register } from "@mergeloop/gate";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as CP from "./containerPorts.ts";
import * as C from "./custody.ts";
import * as JR from "./JobRunner.ts";
import * as J from "./job.ts";
import * as R from "./runner.ts";

type Start = Extract<R.Command, { _tag: "StartContainer" }>;

/** The run the box may be refreshed for, as the record and the row have it now; else none. */
const refreshable = (deps: CP.Deps) =>
  Effect.gen(function* () {
    const job = yield* deps.job;
    const live = C.live(job, yield* Clock.currentTimeMillis);
    const phase = job?.phase;
    if (
      job === undefined ||
      live === undefined ||
      phase === undefined ||
      (phase._tag !== "Preparing" && phase._tag !== "Running" && phase._tag !== "Publishing")
    )
      return undefined;
    // The run as a start of it is, read from the record's live run: its props are what that
    // start registered.
    const start: Start = {
      _tag: "StartContainer",
      attempt: live.attempt,
      run: live.run,
      container: R.CONTAINER[phase._tag],
      inactivityTimeoutMs: R.JOB_CEILING_MS,
    };
    const row = yield* deps.row.get;
    const held = row?.runs?.[start.container];
    if (held === undefined || held.attempt !== live.attempt || held.run !== live.run)
      return undefined;
    if (CP.destroyed(row, start)) return undefined;
    return { job, start };
  });

/** Whether `now` is still the run `was` is. */
const still = (was: Start, now: { readonly start: Start } | undefined) =>
  now !== undefined &&
  now.start.attempt === was.attempt &&
  now.start.run === was.run &&
  now.start.container === was.container;

/** The box as the object wakes: its run's intercepts and timer again, if that run runs. */
export const woken = (
  deps: CP.Deps,
  port: Pick<CP.Port, "exclusive">,
  bound: number = JR.PORT_MS,
): Effect.Effect<JR.Answer<boolean>> =>
  port
    .exclusive(
      Effect.timeoutOption(refreshed(deps), bound).pipe(
        Effect.map((a) => (a._tag === "Some" ? a.value : (JR.Unknown as JR.Answer<boolean>))),
      ),
    )
    .pipe(Effect.catchCause(() => Effect.succeed(JR.Unknown as JR.Answer<boolean>)));

/** The run's intercepts and timer again, if it runs; read again before each step. */
const refreshed = (deps: CP.Deps) =>
  Effect.gen(function* () {
    const first = yield* refreshable(deps);
    if (first === undefined) return JR.Did(false);
    const { start } = first;
    const handle = deps.handles[start.container];
    if (!CP.runs(yield* handle.running, start)) return JR.Did(false);
    const before = yield* refreshable(deps);
    if (before === undefined || !still(start, before)) return JR.Did(false);
    const { host: _, ...base } = C.propsOf(before.job, start, yield* J.keyOf(before.job.request));
    for (const r of Register.registrations(base)) yield* handle.intercept(r);
    if (!still(start, yield* refreshable(deps))) return JR.Did(false);
    yield* handle.setInactivityTimeout(start.inactivityTimeoutMs);
    return JR.Did(true) as JR.Answer<boolean>;
  });

/**
 * The wake as the object runs it: begun as the object activates, which it never holds up, and
 * begun again at each alarm until it answers other than unknown (a failure, a defect included, is
 * unknown). One at a time: one begun while another runs is not begun. Each is bounded as `woken`
 * is, and the object answers its other calls meanwhile.
 */
export const waking = (wake: Effect.Effect<JR.Answer<boolean>>) => {
  let owed = true;
  let running = false;
  const begun = Effect.suspend(() => {
    if (!owed || running) return Effect.void;
    running = true;
    return Effect.asVoid(
      Effect.forkDetach(
        wake.pipe(
          Effect.map((a) => a._tag === "Unknown"),
          Effect.catchCause(() => Effect.succeed(true)),
          Effect.flatMap((again) =>
            Effect.sync(() => {
              owed = again;
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              running = false;
            }),
          ),
        ),
      ),
    );
  });
  return {
    /** As the object activates. */
    activated: begun,
    /** At each alarm: again, if the last answered unknown. */
    alarm: begun,
  };
};
