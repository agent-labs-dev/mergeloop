// A storage operation of the runner's object goes wrong, at any one point of a job's life: the
// object is not evicted, it lives on, and storage works again after. Every storage and alarm
// operation is a point; at each, it fails as a typed failure, dies as a defect (what SQLite's
// errors are in the Durable Object's rows), or is slow while other calls come in. Checked after
// every call returns:
// 1. The alarm is never lost: while the record is there or anything is owed, an alarm is set; and
//    once a call has returned with no drain running, it is due no later than the first of them.
// 2. A failure is never swallowed: a call during which an operation failed returns a failure.
// 3. Nobody waits for good: every call, and every start waiting on another's drain, returns.
// And with the fault gone, the job still ends, with nothing owed.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import type * as J from "../../src/job.ts";
import * as O from "../../src/RunnerObject.ts";
import * as R from "../../src/runner.ts";
import { requestOf } from "../../src/testing.ts";

export type Mode = "fail" | "die" | "slow";
export const MODES: ReadonlyArray<Mode> = ["fail", "die", "slow"];
export type Task = "review" | "rebase" | "fix";
/**
 * How the life goes: as asked; cancelled while it runs; a conflict found; every delivery refused
 * until the job gives up; the first update's answer lost, so the move reads; the first update
 * refused, so the move waits; no update landing, nor answered, so the move confirms at its end.
 */
export type Variant =
  | "plain"
  | "cancelled"
  | "conflict"
  | "undeliverable"
  | "lost update"
  | "refused update"
  | "update never lands";
export interface Scenario {
  readonly task: Task;
  readonly variant: Variant;
}
/** Every task as asked, and each variant on a task it applies to: every state between them. */
export const SCENARIOS: ReadonlyArray<Scenario> = [
  { task: "review", variant: "plain" },
  { task: "rebase", variant: "plain" },
  { task: "fix", variant: "plain" },
  { task: "review", variant: "cancelled" },
  { task: "rebase", variant: "conflict" },
  { task: "review", variant: "undeliverable" },
  { task: "rebase", variant: "lost update" },
  { task: "rebase", variant: "refused update" },
  { task: "rebase", variant: "update never lands" },
];

const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
};
const request = (task: Task): J.Request => requestOf(task, { agent: task !== "rebase" });

/**
 * How long a slow operation takes, and the world's first command, while a start races it; and when
 * the runtime runs a failed alarm handler again. The sweeps take each from `CROSSINGS` in turn.
 */
export type Times = { readonly slowMs: number; readonly retryMs: number };
const TIMES: Times = { slowMs: 2_000, retryMs: 2_000 };

interface Rows {
  job: R.Job | undefined;
  owed: Array<O.Owed>;
  nextId: number;
  last: number;
  alarm: number | null;
}

/**
 * Storage in memory, as SQLite keeps it: a transaction that fails or dies leaves what it found.
 * Operation `at`, counted from 1 over every storage and alarm operation, goes wrong as `mode` says.
 */
const memory = (mode: Mode, at: number, slowMs: number) => {
  const s: Rows = { job: undefined, owed: [], nextId: 1, last: 0, alarm: null };
  /** Every state a record was stored in. */
  const stored = new Set<string>();
  let ops = 0;
  /** Whether the fault has come, and since when the driver last looked. */
  const fault = { fired: false, seen: false };
  const lock = Semaphore.makeUnsafe(1);
  const op = <A>(f: () => A): Effect.Effect<A> =>
    Effect.suspend((): Effect.Effect<A> => {
      if (++ops !== at) return Effect.sync(f);
      fault.fired = true;
      if (mode === "fail") return Effect.fail("storage failed" as never);
      if (mode === "die") return Effect.die("storage died");
      return Effect.andThen(Effect.sleep(slowMs), Effect.sync(f));
    });
  const storage: O.Storage = {
    job: op(() => s.job),
    putJob: (job) =>
      op(() => {
        s.job = job;
        if (job !== undefined) stored.add(R.stateOf(job));
      }),
    owed: op(() => [...s.owed]),
    owe: (cs, when) =>
      op(() => {
        for (const command of cs) s.owed.push({ id: s.nextId++, command, at: when, tries: 0 });
      }),
    retry: (id, when) =>
      op(() => {
        s.owed = s.owed.map((o) => (o.id === id ? { ...o, at: when, tries: o.tries + 1 } : o));
      }),
    strike: (id) =>
      op(() => {
        s.owed = s.owed.filter((o) => o.id !== id);
      }),
    lastAttempt: op(() => s.last),
    setLastAttempt: (n) =>
      op(() => {
        s.last = n;
      }),
    purge: (attempt) =>
      op(() => {
        if (s.job !== undefined && s.job.attempt <= attempt) s.job = undefined;
      }),
    transaction: (effect) =>
      Semaphore.withPermit(
        lock,
        Effect.suspend(() => {
          const saved = { ...s, owed: [...s.owed] };
          return Effect.onExit(effect, (exit) =>
            Effect.sync(() => {
              if (exit._tag === "Failure") Object.assign(s, saved);
            }),
          );
        }),
      ),
  };
  const alarm: O.Alarm = {
    get: op(() => s.alarm),
    set: (when) =>
      op(() => {
        s.alarm = when;
      }),
    delete: op(() => {
      s.alarm = null;
    }),
  };
  return { s, storage, alarm, fault, stored, ops: () => ops };
};

/** A platform that does what it is asked; its first command is slow, as a start may race it. */
const world = (
  variant: Variant,
  branch: { sha: string; lost: boolean },
  slowMs: number,
): O.World => ({
  run: (c) =>
    Effect.gen(function* () {
      if (c._tag === "Revoke" && c.attempt === 0) yield* Effect.sleep(slowMs);
      switch (c._tag) {
        case "AcquireLease":
          return { _tag: "LeaseAcquired", attempt: c.attempt } as const;
        case "ReadPr":
          return { _tag: "PrRead", attempt: c.attempt, pr } as const;
        case "StartContainer":
          return { _tag: "ContainerStarted", attempt: c.attempt, run: c.run } as const;
        case "DestroyRuns":
          return { _tag: "RunsDestroyed", attempt: c.attempt, run: c.run } as const;
        case "CheckContainer":
          return {
            _tag: "ContainerStatus",
            attempt: c.attempt,
            run: c.run,
            check: c.check,
            running: false,
          } as const;
        case "UpdateBranch":
          if (variant === "update never lands") return undefined;
          if (variant === "refused update" && !branch.lost) {
            branch.lost = true;
            return { _tag: "BranchUpdateFailed", attempt: c.attempt, update: c.update } as const;
          }
          branch.sha = c.intent.newSha;
          if (variant === "lost update" && !branch.lost) {
            branch.lost = true;
            return undefined;
          }
          return { _tag: "BranchUpdated", attempt: c.attempt, update: c.update } as const;
        case "ReadBranch":
          return { _tag: "BranchRead", attempt: c.attempt, read: c.read, sha: branch.sha } as const;
        case "Deliver":
          return variant === "undeliverable"
            ? ({ _tag: "DeliveryFailed", attempt: c.attempt } as const)
            : ({ _tag: "Ack", attempt: c.attempt } as const);
        default:
          return undefined;
      }
    }),
});

/** What the container says next, in the state the record is in; else the alarm. */
const next = (job: R.Job | undefined, variant: Variant, said: Set<string>): R.Event | "alarm" => {
  if (job === undefined) return "alarm";
  const state = R.stateOf(job);
  const run = "run" in job.phase ? (job.phase.run as number) : 0;
  const of = { attempt: job.attempt, run };
  switch (state) {
    case "Running:booting":
      return { _tag: "SpecFetched", ...of };
    case "Preparing:booting":
    case "Publishing:booting":
      return { _tag: "PublisherFetched", ...of };
    case "Running:working":
      if (variant === "cancelled" && !said.has("cancel")) {
        said.add("cancel");
        return { _tag: "Cancel", digest: "d1" };
      }
      return { _tag: "Done", ...of, result: { _tag: "Output", output: "{}" } };
    case "Preparing:working":
      return {
        _tag: "Prepared",
        ...of,
        report: variant === "conflict" ? { _tag: "Conflict" } : { _tag: "Clean", created: "new" },
      };
    case "Publishing:working":
      return { _tag: "Published", ...of, report: { _tag: "Created", created: "new" } };
    default:
      return "alarm";
  }
};

const TERMINAL = new Set<string | undefined>(["Delivered", "Undeliverable"]);

export interface Run {
  readonly violations: ReadonlyArray<string>;
  /** Operations the life took: with `at` past them, the fault never came. */
  readonly ops: number;
  readonly states: ReadonlySet<string>;
  readonly faulted: boolean;
  /** Operations taken by the time the start racing a drain had returned. */
  readonly raced: number;
}

/**
 * One life of `task`, with operation `at` going wrong as `mode` says. It begins with a start that
 * races a drain already running, so the start waits on that drain; then the container answers as
 * the record asks, and the alarm fires when due, until the job is delivered and nothing is owed.
 */
export const life = (
  { task, variant }: Scenario,
  mode: Mode,
  at: number,
  { slowMs, retryMs }: Times = TIMES,
) =>
  Effect.gen(function* () {
    const said = new Set<string>();
    const m = memory(mode, at, slowMs);
    const { s } = m;
    const branch = { sha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0", lost: false };
    const violations: Array<string> = [];
    const states = m.stored;
    const bad = (what: string) =>
      violations.push(`${task} ${variant} ${mode} at op ${at}: ${what}`);

    /** Whether the call, forked, returns once the clock moves past every slow thing. */
    const finished = <A, E>(call: Effect.Effect<A, E>, name: string) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.exit(call));
        for (let i = 0; i < 4 && fiber.pollUnsafe() === undefined; i++) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust(slowMs);
        }
        const exit = fiber.pollUnsafe();
        if (exit === undefined) {
          bad(`${name} never returned`);
          yield* Fiber.interrupt(fiber);
          return undefined;
        }
        return exit._tag === "Success" ? exit.value : exit;
      });

    /** After a call returns: the alarm never lost; a fault during it returned. */
    const after = (name: string, exit: { _tag: string } | undefined, draining: boolean) =>
      Effect.gen(function* () {
        const failed = exit !== undefined && exit._tag === "Failure";
        if (m.fault.fired && !m.fault.seen) {
          m.fault.seen = true;
          if (mode !== "slow" && !failed) bad(`${name}: the fault during it was swallowed`);
        } else if (failed) bad(`${name} failed with no fault`);
        const now = yield* Clock.currentTimeMillis;
        const pending = [
          ...(s.job === undefined ? [] : [s.job.tickAt ?? R.nextAlarm(s.job, now)]),
          ...s.owed.map((o) => o.at),
        ];
        if (pending.length === 0) return;
        if (s.alarm === null) return bad(`${name}: no alarm, with the record or owed rows`);
        const due = Math.max(now, Math.min(...pending));
        if (!draining && !failed && s.alarm > due)
          bad(`${name}: alarm at ${s.alarm}, after what is due at ${due}`);
      });

    /** A failed alarm handler: the runtime sets the alarm again, to run it again. */
    const retried = () =>
      Effect.gen(function* () {
        if (s.alarm === null) s.alarm = (yield* Clock.currentTimeMillis) + retryMs;
      });

    const objExit = yield* finished(
      O.serve(m.storage, m.alarm, world(variant, branch, slowMs)),
      "activation",
    );
    if (objExit === undefined)
      return { violations, ops: m.ops(), states, faulted: true, raced: m.ops() };
    if (objExit._tag === "Failure") {
      // Activation failed: the platform builds the object again.
      if (mode === "slow") bad("activation failed with only a slow operation");
      m.fault.seen = true;
    }
    const obj =
      objExit._tag === "Success"
        ? objExit.value
        : yield* O.serve(m.storage, m.alarm, world(variant, branch, slowMs));

    // A drain already running, a revoke of an earlier attempt, while a start comes.
    s.owed.push({ id: s.nextId++, command: { _tag: "Revoke", attempt: 0 }, at: 0, tries: 0 });
    const racing = yield* Effect.forkChild(Effect.exit(obj.alarm));
    yield* Effect.yieldNow;
    const started = yield* finished(obj.start(request(task), "d1"), "a start racing a drain");
    const racedOps = m.ops();
    // The start is let go as the drain's round ends; the drain itself ends after.
    const raced = yield* finished(Fiber.join(racing), "the alarm's drain");
    const racedFailed =
      raced !== undefined && raced._tag === "Success" && raced.value._tag === "Failure";
    if (racedFailed) yield* retried();
    yield* after(
      "a start racing a drain",
      racedFailed ? { _tag: "Failure" } : (started as { _tag: string } | undefined),
      false,
    );

    let ended = false;
    for (let step = 0; step < 120; step++) {
      if (s.job !== undefined && TERMINAL.has(s.job.phase._tag)) ended = true;
      if (ended && s.job === undefined && s.owed.length === 0) break;
      const e = next(s.job, variant, said);
      if (s.job === undefined && !ended) {
        // The start was not taken: its requester asks again.
        const exit = yield* finished(obj.start(request(task), "d1"), "a start asked again");
        yield* after("a start asked again", exit, false);
      } else if (e === "alarm") {
        const when = s.alarm ?? (yield* Clock.currentTimeMillis) + R.TICK_MS;
        const now = yield* Clock.currentTimeMillis;
        if (when > now) yield* TestClock.adjust(when - now);
        // The runtime clears the alarm as it fires it.
        s.alarm = null;
        const exit = yield* finished(obj.alarm, "the alarm");
        if (exit !== undefined && exit._tag === "Failure") yield* retried();
        yield* after("the alarm", exit as { _tag: string } | undefined, false);
      } else if (mode === "slow") {
        // Slow storage: the event, with the alarm and another's call coming meanwhile.
        const fiber = yield* Effect.forkChild(Effect.exit(obj.event(e)));
        yield* Effect.yieldNow;
        const now = yield* Clock.currentTimeMillis;
        if (s.alarm !== null && s.alarm <= now) {
          s.alarm = null;
          yield* Effect.forkChild(obj.alarm);
        }
        yield* Effect.forkChild(obj.event({ _tag: "Cancel", digest: "another" }));
        const exit = yield* finished(Fiber.join(fiber), e._tag);
        yield* after(e._tag, exit as { _tag: string } | undefined, yield* obj.draining);
      } else {
        const exit = yield* finished(obj.event(e), e._tag);
        yield* after(e._tag, exit as { _tag: string } | undefined, false);
      }
    }
    if (!ended || s.job !== undefined || s.owed.length > 0)
      bad(
        `the job did not end: ${s.job === undefined ? "no record" : R.stateOf(s.job)}, ${s.owed.length} owed`,
      );
    return {
      violations,
      ops: m.ops(),
      states,
      faulted: m.fault.fired,
      raced: racedOps,
    } satisfies Run;
  });
