// The driver: the Rust tests' `Run`, over the step machine. A fault mode evicts a step at a GitHub
// or sandbox call of choice, as a Durable Object may be evicted between any two awaits.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Hold, type Lane, type PrNumber, type RepoConfig, RepoName } from "@mergeloop/core";
import {
  Analytics,
  BeforeCommit,
  Billing,
  Builders,
  defaultSettings,
  Flakes,
  Loop,
  Prep,
  Queue,
  QueueConfig,
  RepoStatus,
  ReviewGate,
  Sandbox,
  Workspace,
} from "@mergeloop/queue";
import { Migrations, QueueStore, RepoStore } from "@mergeloop/store";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Statement from "effect/sql/Statement";
import { TestClock } from "effect/testing";
import { type Fake, Hung, type Intercept } from "./FakeGitHub.ts";
import { Scripted } from "./Scripted.ts";

export const REPO = Option.getOrThrow(RepoName.parse("o/r"));

/**
 * What a Durable Object's SQLite refuses and `node:sqlite` takes: more than 100 bound parameters,
 * or more than 100,000 bytes to a statement. As the store's tests hold every statement to it.
 */
const DurableObjectLimits = Layer.succeed(Statement.CurrentTransformer, (statement) =>
  Effect.suspend(() => {
    const [text, params] = statement.compile();
    const bytes = new TextEncoder().encode(text).length;
    return params.length > 100 || bytes > 100_000
      ? Effect.die(
          new Error(`a Durable Object refuses ${params.length} parameters, ${bytes} bytes`),
        )
      : Effect.succeed(statement);
  }),
);

/** A step evicted at an await: nothing it decided was committed. */
export class Evicted extends Error {
  constructor(readonly call: number) {
    super(`evicted at call ${call}`);
  }
}

/** Where the fault mode evicts: before or after the `at`-th call of GitHub or the sandbox. */
export interface Fault {
  readonly at: number;
  readonly when: "before" | "after";
}

/** Every service a test of the queue may use. */
export type Env = Layer.Success<Run["layer"]>;

/** What a tick did: Rust's `Ran`, or `cut` for a tick a restart cut short. */
export type Ran = "job" | "idle" | "cut";

export class Run {
  readonly rebase: Scripted;
  /** The instance's defaults: Rust's `ctx.config.repo_defaults`. */
  settings: RepoConfig.RepoSettings = defaultSettings();
  /** What the dashboard was told of the config file. */
  configError: Option.Option<string> = Option.none();
  /** Every GitHub and sandbox call so far. */
  calls = 0;
  evictions = 0;
  /** Where the run is evicted: one place, or several. */
  fault: Fault | ReadonlyArray<Fault> | undefined;
  /** Changes to GitHub at a time of the test clock, each once: a timed script, which replays leave. */
  readonly scheduled: Array<
    readonly [number, (s: Fake["state"]) => void | Effect.Effect<void, unknown, Queue>]
  > = [];
  /** How the queue runs, over the defaults. */
  config: Partial<QueueConfig["Service"]> = {};
  /** Each alarm goes off twice at once, as a duplicate delivery does. */
  duplicateAlarms = false;
  /** Runs before the `n`-th call, with its arguments: where a test interleaves a webhook. */
  onCall:
    | ((n: number, name: string, args: ReadonlyArray<unknown>) => Effect.Effect<void, unknown>)
    | undefined;
  /** Evicts the step before its `n`-th commit, from 1: the commit is an await too. */
  commitFault: number | undefined;
  /** How long a step evicted waits before its replay: a Durable Object restarted later. */
  replayDelay = 0;
  commits = 0;
  /** The last call since the last commit, as the write log has it. */
  private lastCall: ReadonlyArray<unknown> | undefined;

  constructor(readonly gh: Fake) {
    this.rebase = new Scripted(gh);
  }

  /** Rust's `Run::new`. Getting ready is off in this slice, so the lane takes every PR. */
  static new(gh: Fake): Run {
    return new Run(gh);
  }

  /** Rust's `Run::on_the_lane`: the same here, getting ready being off. */
  static onTheLane(gh: Fake): Run {
    return new Run(gh);
  }

  private readonly intercept: Intercept = <A, E>(
    name: string,
    args: ReadonlyArray<unknown>,
    call: Effect.Effect<A, E>,
  ) =>
    Effect.suspend(() => {
      const n = ++this.calls;
      const hook = this.onCall?.(n, name, args).pipe(Effect.orDie) ?? Effect.void;
      // Read after the hook, which may place a fault on its own call.
      const decide = Effect.suspend((): Effect.Effect<A, E> => {
        const faults: ReadonlyArray<Fault> =
          this.fault === undefined
            ? []
            : Array.isArray(this.fault)
              ? this.fault
              : [this.fault as Fault];
        this.lastCall = [name, ...args.slice(1)];
        const fault = faults.find((f) => f.at === n);
        if (fault?.when === "before") return Effect.die(new Evicted(n));
        if (fault?.when === "after") {
          // GitHub took the call, whose answer the eviction lost: its replay may repeat it, once.
          const logged = [name, ...args.slice(1)];
          this.gh.tolerate = JSON.stringify(logged);
          this.evictedCall = logged;
          return Effect.andThen(Effect.exit(call), Effect.die(new Evicted(n)));
        }
        return call;
      });
      return Effect.andThen(hook, decide);
    });

  /** The call an eviction after it cut short, as the fake logs it. */
  evictedCall: ReadonlyArray<unknown> | undefined;

  /** Everything the queue runs on: an in-memory SQLite, the fake GitHub, the scripted sandbox. */
  get layer() {
    const db = Layer.effectDiscard(Migrations.migrate).pipe(
      Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      Layer.provideMerge(DurableObjectLimits),
    );
    const stores = Layer.mergeAll(RepoStore.layer, QueueStore.layer).pipe(Layer.provideMerge(db));
    const sandbox = Layer.succeed(
      Sandbox,
      Sandbox.of({
        start: (job) =>
          this.intercept("sandbox.start", ["sandbox", job.number, job.id], this.rebase.start(job)),
      }),
    );
    const status = Layer.succeed(
      RepoStatus,
      RepoStatus.of({
        setConfigError: (error) =>
          Effect.sync(() => {
            this.configError = error;
          }),
      }),
    );
    const workspace = Layer.succeed(
      Workspace,
      Workspace.of({ inherited: Effect.sync(() => this.settings) }),
    );
    const commit = Layer.succeed(BeforeCommit, () =>
      Effect.suspend(() => {
        this.commits += 1;
        const last = this.lastCall;
        this.lastCall = undefined;
        if (this.commits !== this.commitFault) return Effect.void;
        // GitHub took the step's calls, whose answers the eviction lost: as after a call, its
        // replay may repeat the last of them, once.
        if (last !== undefined) {
          this.gh.tolerate = JSON.stringify(last);
          this.evictedCall = last;
        }
        return Effect.die(new Evicted(-this.commits));
      }),
    );
    const env = Layer.mergeAll(
      commit,
      this.gh.layer(this.intercept),
      sandbox,
      status,
      workspace,
      QueueConfig.layer(this.config),
      Billing.off,
      Analytics.off,
      ReviewGate.off,
      Prep.off,
      Flakes.off,
      Builders.off,
    );
    // Fresh: a run built inside another's test shares none of its database.
    return Layer.fresh(
      Queue.layer(REPO).pipe(Layer.provideMerge(env), Layer.provideMerge(stores), Layer.orDie),
    );
  }

  /**
   * Rust's `tick`, as one tick step and what it lets happen. First, every step already due when
   * `tick()` is called runs, the tick's own wakeup held back: what a restart or an earlier tick
   * left, as a job cut short, goes on before this tick reads the repo, whatever the times of its
   * wakeups. Then the tick step runs once (again only as a replay of an eviction), and so does
   * every other step that comes due (each lane's job, webhooks, job results, outbox writes), the
   * clock moved to each, until no lane runs a job and no write, pending job result or wakeup but
   * the next tick is left. A tick a job's end asks for, or a poll, is the next `tick()`'s, as the
   * Rust ran no tick while its job ran.
   *
   * The lanes are independent: every lane that runs a job, whenever it started, runs to its end
   * within the tick, and a lane whose job ends starts its next only at the next tick. Where the
   * Rust's tick stopped after a resumed merge it saw rejected, this one goes on to the lane's
   * next PR in the same tick step: that is the independent-lane design, not the Rust's turn-taking.
   * A run left with nothing to wake it fails the test. A step that fails does not stop the
   * others: the tick fails with the first failure once they are done, as the Rust's does.
   */
  tick() {
    const self = this;
    return Effect.gen(function* () {
      const queue = yield* Queue;
      const q = yield* QueueStore;
      const store = yield* RepoStore;
      const ticksDone = () =>
        Effect.map(store.meta(Loop.META.ticksDone), (v) => Number(Option.getOrElse(v, () => "0")));
      const before = yield* ticksDone();
      let tickFailed = false;
      let failure: Option.Option<Cause.Cause<unknown>> = Option.none();
      let finished = false;
      // A job ended once a run the tick saw is gone: also when an eviction lost its report.
      let sawRun = false;
      // Before the tick: what was due already, at the time `tick()` was called.
      let leftover = true;
      for (let guard = 0; ; guard++) {
        if (guard > 20_000) return yield* Effect.die(new Error("the tick never ends"));
        yield* self.results(queue);
        const runs = yield* q.runs;
        if (runs.length > 0) sawRun = true;
        else if (sawRun) finished = true;
        const ticked = tickFailed || (yield* ticksDone()) > before;
        const except = ticked || leftover ? [Loop.TICK] : [];
        const wakeups = (yield* q.wakeups).filter((w) => !except.includes(w.key));
        const writes = (yield* q.outbox(1)).length;
        const pending = self.rebase.completions.length;
        if (ticked && runs.length === 0 && writes === 0 && wakeups.length === 0 && pending === 0) {
          break;
        }
        const exit = yield* Effect.exit(
          self.duplicateAlarms
            ? // A duplicate delivers the same work, results due included: it never starts the
              // driver's tick.
              Effect.all(
                [
                  queue.step(except),
                  Effect.andThen(self.results(queue), queue.step([...except, Loop.TICK])),
                ],
                { concurrency: "unbounded" },
              )
            : Effect.map(queue.step(except), (r) => [r]),
        );
        if (Exit.isFailure(exit)) {
          const defect = Result.getOrUndefined(Cause.findDefect(exit.cause));
          if (defect instanceof Evicted) {
            self.evictions += 1;
            if (self.replayDelay > 0) {
              yield* TestClock.adjust(self.replayDelay);
            }
            continue;
          }
          if (defect instanceof Hung) {
            const cut: Ran = "cut";
            return cut;
          }
          self.gh.tolerate = undefined;
          const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          if (error === undefined) return yield* Effect.failCause(exit.cause);
          if (Option.isNone(failure)) failure = Option.some(exit.cause);
          const key = "key" in error ? error.key : "";
          if (key === Loop.TICK || key.startsWith(`${Loop.TICK}:`)) tickFailed = true;
          continue;
        }
        // The step after an eviction was its replay: a call it did not repeat is not let through.
        self.gh.tolerate = undefined;
        const reports = exit.value.flatMap(Option.toArray);
        if (reports.length > 0) {
          if (reports.some((r) => r.result === "finished")) finished = true;
          continue;
        }
        if (leftover) {
          // Nothing more was due: now the tick.
          leftover = false;
          yield* q.armBy(Loop.TICK, yield* Clock.currentTimeMillis);
          continue;
        }
        const now = yield* Clock.currentTimeMillis;
        // The step may have moved wakeups on, as a delivery that failed does: read them again.
        const later = (yield* q.wakeups).filter((w) => !except.includes(w.key));
        const next = [
          ...later.map((w) => w.at),
          ...self.rebase.completions.map((c) => c.at),
          ...self.scheduled.map(([at]) => at),
          ...Option.toArray(yield* queue.nextAlarm).filter((at) => at > now && later.length > 0),
        ].filter((at) => at > now);
        if (next.length === 0) {
          const stranded = runs.filter(
            (t) =>
              !later.some((w) => w.key === Loop.laneKey(t)) && self.rebase.completions.length === 0,
          );
          if (stranded.length > 0) {
            return yield* Effect.die(new Error(`runs left with nothing to wake them: ${stranded}`));
          }
          if ((yield* q.outbox(1)).length > 0) {
            return yield* Effect.die(new Error("writes left with nothing to make them"));
          }
          break;
        }
        yield* TestClock.setTime(Math.min(...next));
      }
      if (Option.isSome(failure)) return yield* Effect.failCause(failure.value);
      const ran: Ran = finished ? "job" : "idle";
      return ran;
    });
  }

  /** The tick, with its failure as a value: Rust's `try_tick`. */
  tryTick() {
    return Effect.result(this.tick());
  }

  /** Ticks until the lane is idle: Rust's `drain`. */
  drain() {
    const self = this;
    return Effect.gen(function* () {
      for (let i = 0; i < 20; i++) {
        if ((yield* self.tick()) === "idle") return;
      }
      return yield* Effect.die(
        new Error(`the lane does not drain: ${JSON.stringify(yield* self.lane())}`),
      );
    });
  }

  /** Runs everything due, moving the clock on, until nothing is left but the next poll. */
  runUntilIdle() {
    return this.drain();
  }

  /**
   * Ticks through failures until two ticks in a row are idle: what a repo settles to, for a
   * scenario that fails a step on purpose, or queues a PR again for the next tick.
   */
  settle() {
    const self = this;
    return Effect.gen(function* () {
      let idle = 0;
      for (let i = 0; i < 30; i++) {
        const ran = yield* self.tryTick();
        idle = Result.isSuccess(ran) && ran.success === "idle" ? idle + 1 : 0;
        if (idle === 2) return;
      }
      return yield* Effect.die(
        new Error(`the repo does not settle: ${JSON.stringify(yield* self.lane())}`),
      );
    });
  }

  /** At `at` of the test clock, `change` GitHub. */
  at(at: number, change: (s: Fake["state"]) => void | Effect.Effect<void, unknown, Queue>): void {
    this.scheduled.push([at, change]);
  }

  /**
   * Runs the object as deployed: each alarm `runDue`, then the clock to the next alarm, a job's
   * result or a timed change, until `done` or nothing is left. No tick is held back, as `tick()`
   * holds back all but its own. Failed alarms go on, as a Durable Object's next alarm does.
   */
  alarms(done: () => boolean, limit = 500) {
    const self = this;
    return Effect.gen(function* () {
      const queue = yield* Queue;
      for (let i = 0; i < limit && !done(); i++) {
        yield* self.results(queue);
        yield* Effect.result(queue.runDue);
        const now = yield* Clock.currentTimeMillis;
        const next = [
          Option.getOrUndefined(yield* queue.nextAlarm),
          ...self.scheduled.map(([at]) => at),
          ...self.rebase.completions.map((c) => c.at),
        ].filter((at): at is number => at !== undefined);
        if (next.length === 0) return;
        yield* TestClock.setTime(Math.max(now, Math.min(...next)));
      }
    });
  }

  /** The job results due by now, handed to the queue as a job's callback does; and timed changes. */
  private results(queue: Queue["Service"]) {
    const self = this;
    return Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const [i, [at, change]] of [...self.scheduled.entries()].reverse()) {
        if (at <= now) {
          self.scheduled.splice(i, 1);
          const effect = change(self.gh.state);
          if (Effect.isEffect(effect)) yield* Effect.orDie(effect);
        }
      }
      const due = self.rebase.completions.filter((c) => c.at <= now);
      self.rebase.completions = self.rebase.completions.filter((c) => c.at > now);
      for (const c of due) yield* queue.jobFinished(c.id, c.result);
    });
  }

  // What the tests read.

  merged(): Array<PrNumber> {
    return [...this.gh.state.merged];
  }

  labels(n: PrNumber): Array<string> {
    return [...this.gh.state.pr(n).labels];
  }

  commentsOn(n: PrNumber): Array<string> {
    return this.gh.state.comments.filter(([m]) => m === n).map(([, c]) => c);
  }

  lastComment(): string {
    return this.gh.state.comments.at(-1)?.[1] ?? "";
  }

  /** Every event, oldest first: (PR, kind, message). */
  events() {
    return Effect.map(
      Effect.flatMap(RepoStore, (s) => s.events(Option.none(), 1_000_000)),
      (es) => es.map((e) => [e.pr, e.kind, e.message] as const).reverse(),
    );
  }

  /** The event kinds of one PR, in order. */
  kinds(n: PrNumber) {
    return Effect.map(this.events(), (es) => es.filter(([m]) => m === n).map(([, k]) => k));
  }

  /** The messages of a PR's events of `kind`. */
  messages(n: PrNumber, kind: string) {
    return Effect.map(this.events(), (es) =>
      es.filter(([m, k]) => m === n && k === kind).map(([, , message]) => message),
    );
  }

  private exitRecords() {
    return Effect.gen(function* () {
      const store = yield* RepoStore;
      const now = yield* Clock.currentTimeMillis;
      const exits = yield* store.exits(
        {
          outcomes: [],
          days: Option.none(),
          before: Option.none(),
          limit: 1_000_000,
          pr: Option.none(),
          author: Option.none(),
        },
        now,
      );
      return [...exits].reverse();
    });
  }

  /** Each exit's PR, outcome and title, oldest first. */
  exits() {
    return Effect.map(this.exitRecords(), (es) =>
      es.map((e) => [e.pr, e.outcome, e.summary.title] as const),
    );
  }

  /** Each exit's PR, and the head its ejection judged. */
  exitHeads() {
    return Effect.map(this.exitRecords(), (es) =>
      es.map((e) => [e.pr, Option.getOrUndefined(e.head)] as const),
    );
  }

  /** Every lane's entries, with their state as the Rust's `{:?}` prints it. */
  lane() {
    return Effect.map(
      Effect.flatMap(RepoStore, (s) => s.lanes),
      (lanes) =>
        lanes.flatMap((l) => l.lane.entries.map((e) => [e.number, debugState(e.state)] as const)),
    );
  }

  /** The PRs of the lane into `trunk`, if it has one. */
  laneInto(trunk: string) {
    return Effect.map(
      Effect.flatMap(RepoStore, (s) => s.lanes),
      (lanes) =>
        Option.map(Option.fromNullishOr(lanes.find((l) => l.trunk === trunk)), (l) =>
          l.lane.entries.map((e) => e.number),
        ),
    );
  }

  /** The lane of `trunk` as saved. */
  savedLane(trunk: string) {
    return Effect.map(
      Effect.flatMap(RepoStore, (s) => s.lanes),
      (lanes) => Option.fromNullishOr(lanes.find((l) => l.trunk === trunk)?.lane),
    );
  }
}

/** Rust's `{:?}` of an `EntryState`. */
export const debugState = (state: Lane.EntryState): string => {
  switch (state.kind) {
    case "waiting":
      return "Waiting";
    case "active":
      return "Active";
    case "held":
      return `Held(${debugHold(state.hold)})`;
  }
};

const camel = (snake: string): string =>
  snake
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");

const debugValue = (v: unknown): string => {
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(debugValue).join(", ")}]`;
  if (typeof v === "object" && v !== null && "kind" in v) return debugHold(v as Hold.Hold);
  return String(v);
};

/** Rust's `{:?}` of a `Hold`. */
export const debugHold = (hold: Hold.Hold): string => {
  const { kind, ...fields } = hold;
  const entries = Object.entries(fields);
  if (entries.length === 0) return camel(kind);
  return `${camel(kind)} { ${entries.map(([k, v]) => `${k}: ${debugValue(v)}`).join(", ")} }`;
};

export const onHold = Loop.onHold;
export const ENQUEUED = Loop.ENQUEUED;
export { Hold };
