// What a repository's object does with its queue (`@mergeloop/queue`'s `Queue`): hands it what
// a delivery said, runs it when its alarm comes, and sets the alarm to what it says is next. Kept
// apart from the object, which only wires it (`RepoQueue.ts`), so each rule has a test.
//
// - A delivery's facts reach the queue as GitHub said them, in the delivery's own transaction
//   (`Delivery.deliver`): a fork's labelling with its time (`labeled`), every unlabelling with its
//   time (`unlabeled`), the names of a label renamed or deleted (`labelChanged`), then a wake. The
//   door adds no ordering of its own: the loop orders labellings by their time, and a delivery it
//   has applied (by GitHub's delivery id) is skipped whole, as `Heard` keeps it. A fact with no
//   time GitHub's payload could give is not handed over: a pin needs one.
// - The switch (`MERGELOOP_QUEUE`), off unless set to `true`, per deployment: off, deliveries are
//   still taken and their facts recorded, but no step runs, so nothing is written to GitHub, and
//   no alarm is set for steps that would not run.
// - On, the alarm runs what is due (`runDue`, within the loop's budgets and `ALARM_WALL_MS`) and
//   is set again to the queue's next wakeup, never sooner than `ALARM_FLOOR_MS`: Cloudflare runs an
//   alarm set at or before now at once, with no backoff. A failure the queue did not record (a
//   defect, a wakeup left due, an unreadable row) backs off from `RETRY_FIRST_MS` to
//   `RETRY_MAX_MS`, and a repo that keeps failing says so (`Failing`), never retried in silence.
//
// The platform (Cloudflare's documentation, read 2026-12-11): this needs the Workers Paid plan,
// as the sandbox does. Free allows 50 external subrequests an invocation; an alarm here may send
// `GITHUB_REQUESTS_PER_ALARM` (900) to GitHub, every page, retry and token mint counted
// (`RequestCount`), under Paid's 10,000. Paid gives an invocation 30 s of CPU by default, raised to
// its most, 5 minutes, for the Api's objects (`Api.ts`), and an alarm 15 minutes of wall time,
// under which `ALARM_WALL_MS` stops the steps; an alarm is delivered at least once, one at a time
// per object, and retried six times after a throw, which this never does.
import type { Views } from "@mergeloop/api/routes";
import { Loop, type Queue, type StepFailed } from "@mergeloop/queue";
import type { DoorMessage } from "@mergeloop/webhooks";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { exactlyTrue } from "./DevRoutes.ts";

/** The Worker variable that lets a deployment's queues run: `"true"`, or they record only. */
export const QUEUE_SWITCH = "MERGELOOP_QUEUE";

/** Whether this deployment's queues run, read as the plan binds it: exactly `true`, or off. */
export const queueSwitchAtRuntime = exactlyTrue(QUEUE_SWITCH);

/** The queue's door calls for `message`, in order: all store writes, no call to GitHub. */
export const handOver = (queue: Queue["Service"], message: DoorMessage) =>
  Effect.gen(function* () {
    if (Option.isSome(message.forkLabeled)) {
      const f = message.forkLabeled.value;
      if (Option.isSome(f.at)) yield* queue.labeled(f.number, f.label, f.head, f.at.value);
    }
    if (Option.isSome(message.unlabeled)) {
      const u = message.unlabeled.value;
      if (Option.isSome(u.at)) yield* queue.unlabeled(u.number, u.label, u.at.value);
    }
    if (message.labelChanged.length > 0) yield* queue.labelChanged(message.labelChanged);
    yield* queue.wake;
  });

/**
 * The alarm the object should hold after a delivery: the queue's next wakeup when the switch is
 * on, an earlier pending alarm standing; none when it is off or the queue has nothing due.
 */
export const alarmFor = (on: boolean, next: Option.Option<number>, pending: number | null) => {
  if (!on || Option.isNone(next)) return pending;
  return pending === null ? next.value : Math.min(pending, next.value);
};

/** The soonest an alarm comes again after one that ran: never at once. */
export const ALARM_FLOOR_MS = 1_000;
/** After a failure, the first wait; it doubles with each failure in a row, up to the bound. */
export const RETRY_FIRST_MS = 60_000;
export const RETRY_MAX_MS = 30 * 60_000;
/** How long an alarm's steps may run: well under the platform's 15 minutes for an alarm. */
export const ALARM_WALL_MS = 5 * 60_000;
/** Failures in a row after which a repo's queue is logged as failing, at every alarm. */
export const FAILING_AFTER = 3;

/**
 * Why an alarm failed, as a repo's lanes say it to whoever reads them: a closed set of our own
 * sentences. What failed in detail goes to the log only.
 */
export const FAILURES = {
  "no-app": "this deployment has no GitHub App yet",
  "app-unreadable": "the GitHub App could not be read",
  "app-key": "the GitHub App's key does not import",
  store: "the workspace's records could not be read",
  unrecorded: "a step failed in a way the queue did not record",
  slow: "its steps ran past their time",
  unreadable: "its next wakeup could not be read",
  holds: "it holds something it cannot act on, which the log names",
} as const;
export type Failure = keyof typeof FAILURES;

/** A repo whose alarms keep failing: since when, how many in a row, and the last failure. */
export interface Failing {
  readonly since: number;
  readonly count: number;
  readonly failure: Failure;
}

/** Whether a step's key is the tick's, or a part of it: each trunk's, under the tick's key. */
const isTick = (key: string): boolean => key === Loop.TICK || key.startsWith(`${Loop.TICK}:`);

/** What one alarm came to. */
export type Ran =
  /**
   * The steps ran (their wakeups' keys), or none was due; the queue's next wakeup. With `failing`,
   * the tick met the queue's own defect, which comes again each tick until what the queue holds
   * changes: counted as the repo's failing, on the queue's own timing, its other work going on.
   * With `tickRan`, a step failed with something the queue recorded and the tick ran in that alarm
   * without the defect: clean, or failing with something else.
   */
  | {
      readonly kind: "ran";
      readonly steps: ReadonlyArray<string>;
      readonly next: Option.Option<number>;
      readonly failing?: { readonly failure: Failure; readonly detail: string };
      readonly tickRan?: true;
    }
  /** What the queue did not handle: what, as the lanes say it, and its detail for the log. */
  | { readonly kind: "failed"; readonly failure: Failure; readonly detail: string }
  /** Nothing to run: the switch off, no repository held, or its queue off. No alarm. */
  | { readonly kind: "idle"; readonly why: string };

/**
 * Whether an alarm that `ran` clears `failing`: the tick's defect, only once the tick ran without
 * it, so an alarm in which the tick did not run leaves it as it was; any other failure, as the
 * queue ran.
 */
const clears = (ran: Extract<Ran, { readonly kind: "ran" }>, failing: Failing): boolean =>
  failing.failure !== "holds" || ran.steps.includes(Loop.TICK) || ran.tickRan === true;

/**
 * The alarm after one that `ran` at `now`, and what the repo's failures say now. Nothing to run
 * keeps no failure: what failed is not the queue's while it does not run.
 */
export const alarmAfter = (
  now: number,
  ran: Ran,
  failing: Option.Option<Failing>,
): { readonly at: number | null; readonly failing: Option.Option<Failing> } => {
  const count = Option.match(failing, { onNone: () => 1, onSome: (f) => f.count + 1 });
  const since = Option.match(failing, { onNone: () => now, onSome: (f) => f.since });
  switch (ran.kind) {
    case "ran":
      return {
        at: Option.match(ran.next, {
          onNone: () => null,
          onSome: (at) => Math.max(at, now + ALARM_FLOOR_MS),
        }),
        failing:
          ran.failing === undefined
            ? Option.filter(failing, (f) => !clears(ran, f))
            : Option.some({ since, count, failure: ran.failing.failure }),
      };
    case "failed": {
      const wait = Math.min(RETRY_FIRST_MS * 2 ** Math.min(count - 1, 30), RETRY_MAX_MS);
      return { at: now + wait, failing: Option.some({ since, count, failure: ran.failure }) };
    }
    case "idle":
      return { at: null, failing: Option.none() };
  }
};

/** The alarm to hold: `at`, or an earlier one a delivery set while the alarm ran. */
export const keepEarlier = (at: number | null, pending: number | null): number | null =>
  at === null ? pending : pending === null ? at : Math.min(at, pending);

/**
 * The pending alarm that stands, of `pending` as the platform reports it: the one rule every
 * reader of the alarm keeps, never pushing one that stands later. While an alarm's handler runs
 * (`running`), the platform reports the firing alarm's own time until a set: one at or before now
 * is that, none, as the platform drops it when the handler ends, and only a later one, or one set
 * while it ran (`setWhileRunning`) however soon, stands. Outside a handler an overdue alarm is
 * pending still, and runs: it stands.
 */
export const livePending = (
  pending: number | null,
  running: boolean,
  setWhileRunning: boolean,
  now: number,
): number | null =>
  pending !== null && (!running || pending > now || setWhileRunning) ? pending : null;

/** The alarm to hold once one has run: `at`, or an earlier one pending that stands. */
export const heldAfter = (
  at: number | null,
  pending: number | null,
  setWhileRunning: boolean,
  now: number,
): number | null => keepEarlier(at, livePending(pending, true, setWhileRunning, now));

/** Whether `at` is to be set: only when it differs from the pending alarm. */
export const setsAlarm = (at: number | null, pending: number | null): at is number =>
  at !== null && at !== pending;

/**
 * The alarm a job's fact calls for: the queue's next wake-up, never at or before now, or the
 * pending alarm that stands (`live`, `livePending`) where it is sooner. Where the caller does not
 * say which stands, a later one does.
 */
export const alarmForFact = (
  on: boolean,
  next: Option.Option<number>,
  pending: number | null,
  now: number,
  live: number | null = pending !== null && pending > now ? pending : null,
): number | null => {
  if (!on || Option.isNone(next)) return pending;
  const wanted = Math.max(next.value, now + 1);
  return live === null ? wanted : Math.min(live, wanted);
};

/**
 * A job's fact and the alarm it calls for, in one transaction, as a delivery's are: an object
 * ended between the two cannot leave the fact without its wake-up.
 */
export const factWithAlarm = <E, R, E2, R2>(
  transaction: <A, E3, R3>(self: Effect.Effect<A, E3, R3>) => Effect.Effect<A, E3 | E2, R3>,
  alarms: {
    readonly get: Effect.Effect<number | null, E2, R2>;
    readonly set: (at: number) => Effect.Effect<void, E2, R2>;
    /** The pending alarm, and the one of it that stands, where the caller knows. */
    readonly pending?: (
      now: number,
    ) => Effect.Effect<{ readonly at: number | null; readonly live: number | null }, E2, R2>;
  },
  o: {
    readonly fact: Effect.Effect<void, E, R>;
    readonly on: Effect.Effect<boolean, E2, R2>;
    readonly next: Effect.Effect<Option.Option<number>, E2, R2>;
  },
) =>
  transaction(
    Effect.gen(function* () {
      yield* o.fact;
      const next = yield* o.next;
      const now = yield* Clock.currentTimeMillis;
      const pending =
        alarms.pending === undefined
          ? { at: yield* alarms.get, live: undefined }
          : yield* alarms.pending(now);
      const at = alarmForFact(yield* o.on, next, pending.at, now, pending.live);
      if (setsAlarm(at, pending.at)) yield* alarms.set(at);
    }),
  );

/** What `error` says: its tag and message, or its text. */
const said = (error: unknown): string => {
  if (typeof error !== "object" || error === null) return String(error);
  const e = error as {
    readonly _tag?: unknown;
    readonly message?: unknown;
    readonly reason?: unknown;
  };
  const text =
    typeof e.message === "string" && e.message !== "" ? e.message : String(e.reason ?? "");
  return typeof e._tag === "string" ? `${e._tag}: ${text}` : text;
};

/** What failed, for the log only: a step's by its wakeup's key. */
export const detail = (cause: Cause.Cause<unknown>): string => {
  const e = Cause.squash(cause) as { readonly key?: unknown; readonly error?: unknown };
  const text =
    typeof e === "object" && e !== null && "error" in e
      ? `${String(e.key) === "" ? "" : `${String(e.key)}: `}${said(e.error)}`
      : said(e);
  return text.slice(0, 1000);
};

const SLOW = `ran past its ${ALARM_WALL_MS / 60_000} minutes`;

/**
 * The due steps of `queue`, within `ALARM_WALL_MS`, then its next wakeup. Never fails.
 *
 * An alarm whose failures were all recorded (`StepFailed.recorded`: the queue folds them with
 * `oneFailure`, which answers unrecorded if any one was) is the queue's: it
 * committed what follows and set that wakeup again (a rate limit, a lane's failure, one trunk's
 * tick among them) while the other wakeups went on. Only what the queue did not handle is
 * `failed`, and backs off: a failure it could not record (before any wakeup was taken, or reading
 * or committing the step itself, whose wakeup stays due), a defect, the wall-clock bound, or a
 * next wakeup it cannot read.
 */
export const ranAlarm = (queue: Queue["Service"]): Effect.Effect<Ran> =>
  Effect.gen(function* () {
    const steps = yield* Effect.exit(
      queue.runDue.pipe(
        Effect.timeoutOrElse({ duration: ALARM_WALL_MS, orElse: () => Effect.die(SLOW) }),
      ),
    );
    const next = yield* Effect.exit(queue.nextAlarm);
    if (Exit.isFailure(next)) {
      return { kind: "failed", failure: "unreadable", detail: detail(next.cause) } as const;
    }
    if (Exit.isSuccess(steps)) {
      return { kind: "ran", steps: steps.value.map((r) => r.key), next: next.value } as const;
    }
    const recorded =
      !Cause.hasDies(steps.cause) &&
      Option.exists(
        Cause.findErrorOption(steps.cause),
        (e) => e._tag === "StepFailed" && e.recorded,
      );
    if (!recorded) {
      const what = detail(steps.cause);
      return { kind: "failed", failure: what === SLOW ? "slow" : "unrecorded", detail: what };
    }
    const failed = Option.getOrUndefined(Cause.findErrorOption(steps.cause)) as StepFailed;
    // The tick's, or a part of it: each trunk's runs under the tick's key and the trunk's.
    const tick = isTick(failed.key);
    // The tick meeting the queue's own defect is the repo's: counted as failing, so the lanes say
    // it. A lane's own step meeting it is its job's, which the lane's failure path ends and tells.
    if (
      tick &&
      (failed.failure as { readonly _tag?: unknown } | undefined)?._tag === "QueueFailed"
    ) {
      const failing = { failure: "holds", detail: detail(steps.cause) } as const;
      return { kind: "ran", steps: [], next: next.value, failing } as const;
    }
    yield* Effect.logWarning(`a queue step failed: ${detail(steps.cause)}`);
    // The tick ran beside the failure reported, or is it: the alarm's one failure names every
    // step that ran in it.
    return tick || (failed.ran ?? []).some(isTick)
      ? ({ kind: "ran", steps: [], next: next.value, tickRan: true } as const)
      : ({ kind: "ran", steps: [], next: next.value } as const);
  });

/**
 * A repo's lanes as the queue's route shows them, each saying so when its alarms have failed
 * `FAILING_AFTER` times in a row or more; with no lane, an entry of its own that says so.
 */
export const lanesSaying = (
  repo: string,
  lanes: ReadonlyArray<Views.LaneView>,
  failing: Option.Option<Failing>,
): ReadonlyArray<Views.LaneView> => {
  if (Option.isNone(failing) || failing.value.count < FAILING_AFTER) return lanes;
  const f = failing.value;
  const unavailable = `its queue keeps failing, ${f.count} times since ${new Date(f.since).toISOString()}: ${FAILURES[f.failure]}`;
  return lanes.length === 0
    ? [{ repo, trunk: "", entries: [], batch: null, unavailable }]
    : lanes.map((lane) => ({ ...lane, unavailable }));
};
