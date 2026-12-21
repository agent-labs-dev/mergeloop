// The driver: the Rust tests' `Run`, over the step machine. A fault mode evicts a step at a GitHub
// or sandbox call of choice, as a Durable Object may be evicted between any two awaits.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Hold, type Lane, type PrNumber, type RepoConfig, RepoName } from "@mergeloop/core";
import {
  Analytics,
  Billing,
  Builders,
  defaultSettings,
  GettingReady,
  Loop,
  Prep,
  Queue,
  QueueConfig,
  RepoStatus,
  ReviewGate,
  Sandbox,
  Workspace,
} from "@mergeloop/queue";
import { Migrations, QueueStore, RepoStore, ReviewStore, StoreError } from "@mergeloop/store";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Statement from "effect/sql/Statement";
import { TestClock } from "effect/testing";
import { type Fake, Hung, type Intercept, TRIGGER } from "./FakeGitHub.ts";
import { Scripted, scriptRun } from "./Scripted.ts";

export const REPO = Option.getOrThrow(RepoName.parse("o/r"));

/**
 * What a Durable Object's SQLite refuses and `node:sqlite` takes: more than 100 bound parameters,
 * or more than 100,000 bytes to a statement. As the store's tests hold every statement to it.
 */
/**
 * Whether the fiber runs inside a transaction the driver hooked: every write to the store must,
 * so that every commit is one an eviction can cut, and none goes around the sweep.
 */
export const Hooked = Context.Reference<boolean>("test/Hooked", { defaultValue: () => false });

/** A test's setup, written to the store as an earlier run or a webhook left it: no step's. */
export const seed = <A, E, R>(setup: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(setup, Hooked, true);

/** Every lane read with its merge intent as one stored before a stack's kept its layers' heads. */
export const intentsStoredBefore = (store: RepoStore["Service"]): Partial<RepoStore["Service"]> => {
  const before = (lane: Lane.Lane): Lane.Lane => ({
    ...lane,
    merging: Option.map(lane.merging, ({ heads: _, ...merge }) => merge),
  });
  return {
    loadLane: (trunk) => Effect.map(store.loadLane(trunk), before),
    lanes: Effect.map(store.lanes, (all) => all.map((l) => ({ ...l, lane: before(l.lane) }))),
  };
};

/** A write to the store outside a hooked transaction. */
export class WriteOutsideTransaction extends Error {}

const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i;

const durableObjectLimits = (statements: Array<string>) =>
  Layer.succeed(Statement.CurrentTransformer, (statement, _sql, fiber) =>
    Effect.suspend(() => {
      const [text, params] = statement.compile();
      statements.push(text);
      const bytes = new TextEncoder().encode(text).length;
      if (params.length > 100 || bytes > 100_000) {
        return Effect.die(
          new Error(`a Durable Object refuses ${params.length} parameters, ${bytes} bytes`),
        );
      }
      if (WRITE.test(text) && !fiber.getRef(Hooked)) {
        return Effect.die(new WriteOutsideTransaction(`a write outside a transaction: ${text}`));
      }
      return Effect.succeed(statement);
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

/**
 * What runs a run's jobs, in place of the scripted sandbox's start and its results' delivery: for
 * a suite that runs the loop's tests through another sandbox over the same script (the
 * requester's adapter over a fake runner). Unset, the script runs them itself.
 */
export interface Jobs {
  readonly sandbox: (run: Run) => Sandbox["Service"];
  /** Hands the queue each result due by now, as `Run.results` hands the script's. */
  readonly results: (run: Run, queue: Queue["Service"]) => Effect.Effect<void, never, Env>;
}
export const jobsThrough: { current: Jobs | undefined } = { current: undefined };

/** What a tick did: Rust's `Ran`, or `cut` for a tick a restart cut short. */
export type Ran = "job" | "idle" | "cut";

export class Run {
  readonly rebase: Scripted;
  /** The instance's defaults: Rust's `ctx.config.repo_defaults`. */
  settings: RepoConfig.RepoSettings = defaultSettings();
  /** What the dashboard was told of the config file. */
  configError: Option.Option<string> = Option.none();
  /** What each read of the repo recorded: its visibility, and the trigger label it ran with. */
  repoReads: Array<{ readonly isPrivate: boolean; readonly label: string }> = [];
  /** How recording a read goes wrong, where it does: a store's failure, a defect, a hang, an interruption. */
  repoReadFails: false | "fails" | "dies" | "hangs" | "interrupts" = false;
  /** How many times a read was recorded, or tried to be. */
  repoReadCalls = 0;
  /** Every GitHub and sandbox call so far. */
  calls = 0;
  evictions = 0;
  /** Where the run is evicted: one place, or several. */
  fault: Fault | ReadonlyArray<Fault> | undefined;
  /** Changes to GitHub at a time of the test clock, each once: a timed script, which replays leave. */
  readonly scheduled: Array<
    readonly [number, (s: Fake["state"]) => void | Effect.Effect<void, unknown, Queue>]
  > = [];
  /** The billing gate, off unless a test turns it on. */
  billing: Billing["Service"] | undefined;
  /** The build lane's developers, off unless a test turns them on. */
  builders: Builders["Service"] | undefined;
  /** Getting ready off the lane, off unless a test turns it on. */
  prep: Prep["Service"] | undefined;
  /** The review gate, what a test sets of it: off otherwise. */
  review: Partial<ReviewGate["Service"]> | undefined;
  /**
   * A whole review gate in its place, over the run's own reviews (`ReviewStore`, on the run's
   * database): the real one, where a test of the review package wires it.
   */
  reviewGate: Layer.Layer<ReviewGate, never, ReviewStore> | undefined;
  /** The queue store's calls as a test makes them, over the real ones. */
  queueStore: ((q: QueueStore["Service"]) => Partial<QueueStore["Service"]>) | undefined;
  /** The repo's store, as a test changes it. */
  repoStore: ((r: RepoStore["Service"]) => Partial<RepoStore["Service"]>) | undefined;
  /** How the queue runs, over the defaults. */
  config: Partial<QueueConfig["Service"]> = {};
  /** Each alarm goes off twice at once, as a duplicate delivery does. */
  duplicateAlarms = false;
  /** Runs before the `n`-th call, with its arguments: where a test interleaves a webhook. */
  onCall:
    | ((n: number, name: string, args: ReadonlyArray<unknown>) => Effect.Effect<void, unknown>)
    | undefined;
  /**
   * Evicts before the `n`-th transaction, from 1: each of the store's commits is an await too,
   * whatever makes it.
   */
  commitFault: number | undefined;
  /** How long a step evicted waits before its replay: a Durable Object restarted later. */
  replayDelay = 0;
  commits = 0;
  /** Every statement the store ran, as SQL. */
  readonly statements: Array<string> = [];
  /** The transactions that committed. */
  committed = 0;
  /** The calls GitHub took since the last commit, as the write log has them: what a replay may repeat. */
  private sinceCommit: Array<ReadonlyArray<unknown>> = [];

  constructor(readonly gh: Fake) {
    this.rebase = new Scripted(gh);
  }

  /**
   * Rust's `Run::new`: getting a PR ready is on, as the Rust's `config.prep`. Its jobs are asked
   * for, and run only where a test runs them, as the Rust's `prep::drain`.
   */
  static new(gh: Fake): Run {
    const run = new Run(gh);
    // As the Rust's tests of the tick: what is asked waits, and no job beside the lane runs.
    run.prep = GettingReady.prepOn({ jobs: () => run.prepJobs });
    return run;
  }

  /** Whether getting ready's jobs beside the lane run: `jobsBesideTheLane`. */
  prepJobs = false;

  /** The rows of the jobs getting ready asked for, or runs, on `trunk`. */
  private prepRows(trunk: string) {
    return Effect.map(
      Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
      (rows) => rows.filter((r) => GettingReady.askedOf(r.spec)?.trunk === trunk),
    );
  }

  /** The failed jobs run again, their notes and refusals, as the store keeps them. */
  flakes() {
    return Effect.flatMap(QueueStore, (q) => q.flakes);
  }

  /**
   * The jobs getting ready asked for on `trunk` and that have not started: Rust's `asked`. A stop
   * still asked of a job is none, nor a rerun already asked of GitHub.
   */
  prepAsked(trunk = "main") {
    return Effect.map(this.prepRows(trunk), (rows) =>
      rows
        .filter(
          (r) =>
            !r.started && !("stopping" in (r.spec as object)) && !("rerun" in (r.spec as object)),
        )
        .map((r) => [r.pr, (r.spec as { asked: GettingReady.Asked }).asked.work] as const),
    );
  }

  /** Its jobs on `trunk` start, as Rust's `take` hands them to their tasks: they hold their PRs. */
  prepTake(trunk = "main") {
    return seed(
      Effect.flatMap(QueueStore, (q) =>
        Effect.flatMap(this.prepRows(trunk), (rows) =>
          Effect.forEach(rows, (r) => q.jobStarted(r.id), { discard: true }),
        ),
      ),
    );
  }

  /** PR `n`'s job ends, its claim with it: Rust's `end_job`. */
  prepEnd(n: number, trunk = "main") {
    return seed(
      Effect.flatMap(QueueStore, (q) =>
        Effect.flatMap(this.prepRows(trunk), (rows) =>
          Effect.forEach(
            rows.filter((r) => r.pr === n),
            (r) => q.deleteJob(r.id),
            { discard: true },
          ),
        ),
      ),
    );
  }

  /** Holds PR `n` as a running job would, if no job has it: Rust's `claim`. Its row's id. */
  prepClaim(n: number, trunk = "main") {
    return seed(
      Effect.flatMap(QueueStore, (q) =>
        Effect.flatMap(q.jobsUnder(GettingReady.PREP_KEY), (rows) =>
          rows.some((r) => r.pr === n)
            ? Effect.succeedNone
            : Effect.map(
                q.addJob({
                  id: `claim/${n}/${rows.length}`,
                  trunk: GettingReady.PREP_KEY,
                  pr: n,
                  spec: {
                    asked: { trunk, hold: { kind: "prep_fixing" }, work: { kind: "rebase" } },
                  },
                  startedAt: 0,
                  deadline: Number.MAX_SAFE_INTEGER,
                }),
                () => Option.some(`claim/${n}/${rows.length}`),
              ),
        ),
      ),
    );
  }

  /** The jobs asked for that never started are gone: Rust's `start_over`, and `abort_wanted`. */
  prepStartOver(trunk = "main") {
    return seed(
      Effect.flatMap(QueueStore, (q) =>
        Effect.flatMap(this.prepRows(trunk), (rows) =>
          Effect.forEach(
            rows.filter((r) => !r.started),
            (r) => q.deleteJob(r.id),
            { discard: true },
          ),
        ),
      ),
    );
  }

  /** Getting ready could not settle PR `n` at `head`: Rust's `leave_to_lane`. */
  prepLeave(n: number, head: string) {
    return seed(
      Effect.flatMap(Clock.currentTimeMillis, (at) =>
        Effect.flatMap(QueueStore, (q) =>
          q.setPrepMark({ pr: n, kind: "left", head, at, why: Option.none() }),
        ),
      ),
    );
  }

  /**
   * Getting ready on, its jobs beside the lane run as a deployment runs them, or not, as the Rust's
   * tests of the tick run it: what is asked then waits. Its memory kept.
   */
  jobsBesideTheLane(on: boolean): this {
    this.prepJobs = on;
    return this;
  }

  /** Rust's `Run::on_the_lane`: getting ready off, so the lane takes every PR. */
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
        const logged = [name, ...args.slice(1)];
        this.lastCall = name;
        const fault = faults.find((f) => f.at === n);
        if (fault?.when === "before") return this.evict(n);
        // Only a call GitHub took is made: one it refused may be made again by anyone.
        const made = Effect.tap(call, () =>
          Effect.sync(() => {
            this.sinceCommit.push(logged);
          }),
        );
        if (fault?.when === "after") {
          // GitHub took the call, or refused it, and the eviction lost the answer.
          this.evictedCall = logged;
          return Effect.andThen(
            Effect.exit(made),
            Effect.suspend(() => this.evict(n)),
          );
        }
        return made;
      });
      return Effect.andThen(hook, decide);
    });

  /** Every call an eviction let repeat, as the fake logs it, in JSON. */
  readonly repeatable: Array<string> = [];

  /** The call an eviction after it cut short, as the fake logs it. */
  evictedCall: ReadonlyArray<unknown> | undefined;

  /** The name of the last call made, answered or not. */
  private lastCall: string | undefined;

  /** The last call made before the (first) eviction, answered or not: where the cut fell. */
  evictedAfter: string | undefined;

  /**
   * An eviction: what was not committed is lost, and GitHub's calls since the last commit may
   * each repeat once in the replay, as their answers were lost with it.
   */
  private evict(at: number): Effect.Effect<never> {
    this.evictedAfter ??= this.lastCall;
    this.gh.tolerate = this.sinceCommit.map((c) => JSON.stringify(c));
    this.repeatable.push(...this.gh.tolerate);
    this.sinceCommit = [];
    return Effect.die(new Evicted(at));
  }

  /** What the replay did not repeat is not let through later. */
  private untolerate(): void {
    this.gh.tolerate = [];
  }

  /** Before each outermost transaction of the store: where a commit fault evicts. */
  private beforeTransaction(): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.commits += 1;
      if (this.commits === this.commitFault) return this.evict(-this.commits);
      this.sinceCommit = [];
      return Effect.void;
    });
  }

  /** Everything the queue runs on: an in-memory SQLite, the fake GitHub, the scripted sandbox. */
  get layer() {
    const db = Layer.effectDiscard(Effect.provideService(Migrations.migrate, Hooked, true)).pipe(
      Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      Layer.provideMerge(durableObjectLimits(this.statements)),
    );
    // Every transaction of the store is hooked: an eviction may cut any commit, and a write
    // outside one fails the test.
    const self = this;
    const hooked = Layer.effect(
      RepoStore,
      Effect.map(RepoStore, (store) =>
        RepoStore.of({
          ...store,
          ...self.repoStore?.(store),
          transaction: (body) =>
            Effect.gen(function* () {
              if (yield* Hooked) return yield* store.transaction(body);
              yield* self.beforeTransaction();
              const done = yield* store.transaction(Effect.provideService(body, Hooked, true));
              self.committed += 1;
              return done;
            }),
        }),
      ),
    ).pipe(Layer.provide(RepoStore.layer));
    const patch = this.queueStore;
    const queueStore =
      patch === undefined
        ? QueueStore.layer
        : Layer.effect(
            QueueStore,
            Effect.map(QueueStore, (q) => QueueStore.of({ ...q, ...patch(q) })),
          ).pipe(Layer.provide(QueueStore.layer));
    // The reviews' store too, for a review gate a test wires: its layer reads nothing until asked.
    const stores = Layer.mergeAll(hooked, queueStore, ReviewStore.layer).pipe(
      Layer.provideMerge(db),
    );
    // The sandbox reports its runs to the test's billing, as the server binds the requester's: read
    // as each is told, for a test that sets its billing after the run is made.
    this.rebase.runs = {
      counted: (run, isPrivate) =>
        Effect.suspend(() => this.billing?.jobStarted(isPrivate, run) ?? Effect.void),
      // A run refused, or never held, taken back as the billing's own refusal; one not run, as
      // the proxy's record says, as a run not run. As the server binds it.
      takenBack: (run, isPrivate, why) =>
        Effect.suspend(() =>
          why === "not run"
            ? (this.billing?.jobEnded(isPrivate, run) ?? Effect.void)
            : (this.billing?.jobRefused(isPrivate, run) ?? Effect.void),
        ),
    };
    const through = jobsThrough.current?.sandbox(this);
    const sandbox = Layer.succeed(
      Sandbox,
      Sandbox.of({
        start: (job) =>
          this.intercept(
            "sandbox.start",
            ["sandbox", job.number, job.id],
            through === undefined ? this.rebase.start(job) : through.start(job),
          ),
        // Not a call a fault is placed at: a cancel is best effort, and changes nothing here.
        cancel: (id) => (through === undefined ? this.rebase.cancel(id) : through.cancel(id)),
        // The scripted sandbox counts nothing of its own: nothing to settle as a job ends.
        ending: (id) => (through === undefined ? Effect.void : through.ending(id)),
        ...(through === undefined
          ? { stop: (id: string) => this.rebase.stop(id) }
          : through.stop === undefined
            ? {}
            : { stop: through.stop }),
        ...(through === undefined
          ? this.rebase.saysStoppable
            ? { stoppable: (id: string) => this.rebase.stoppable(id) }
            : {}
          : through.stoppable === undefined
            ? {}
            : { stoppable: through.stoppable }),
        ...((through?.waitsMs ?? this.rebase.waitsMs) === undefined
          ? {}
          : { waitsMs: through?.waitsMs ?? this.rebase.waitsMs }),
      }),
    );
    const status = Layer.succeed(
      RepoStatus,
      RepoStatus.of({
        setConfigError: (error) =>
          Effect.sync(() => {
            this.configError = error;
          }),
        setRepoRead: (isPrivate, settings) =>
          Effect.suspend(() => {
            this.repoReadCalls++;
            switch (this.repoReadFails) {
              case "fails":
                return Effect.fail(
                  new StoreError({ message: "save repo read", cause: "D1_OVERLOADED_42" }),
                );
              case "dies":
                return Effect.die(new Error("the store's driver threw"));
              case "hangs":
                return Effect.never;
              case "interrupts":
                return Effect.interrupt;
              default:
                return Effect.sync(() => {
                  this.repoReads.push({ isPrivate, label: settings.label });
                });
            }
          }),
      }),
    );
    const workspace = Layer.succeed(
      Workspace,
      Workspace.of({ inherited: Effect.sync(() => this.settings) }),
    );
    // The fake times label changes by the test's clock.
    const clock = Layer.effectDiscard(
      Clock.clockWith((c) =>
        Effect.sync(() => {
          this.gh.state.clock = c;
        }),
      ),
    );
    const env = Layer.mergeAll(
      clock,
      this.gh.layer(this.intercept),
      sandbox,
      status,
      workspace,
      QueueConfig.layer(this.config),
      this.billing === undefined ? Billing.off : Layer.succeed(Billing, this.billing),
      Analytics.off,
      this.reviewGate ??
        (this.review === undefined
          ? ReviewGate.off
          : Layer.succeed(ReviewGate, { hold: () => Effect.succeedNone, ...this.review })),
      this.prep === undefined ? Prep.off : Layer.succeed(Prep, this.prep),
      this.builders === undefined ? Builders.off : Layer.succeed(Builders, this.builders),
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
      yield* self.forksLabeled();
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
          self.untolerate();
          const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          if (error === undefined) return yield* Effect.failCause(exit.cause);
          if (Option.isNone(failure)) failure = Option.some(exit.cause);
          const key = "key" in error ? error.key : "";
          if (key === Loop.TICK || key.startsWith(`${Loop.TICK}:`)) tickFailed = true;
          continue;
        }
        // The step after an eviction was its replay: a call it did not repeat is not let through.
        self.untolerate();
        yield* self.invariants();
        const reports = exit.value.flatMap(Option.toArray);
        if (reports.length > 0) {
          if (reports.some((r) => r.result === "finished")) finished = true;
          continue;
        }
        if (leftover) {
          // Nothing more was due: now the tick.
          leftover = false;
          // The driver's own control of when the tick runs: no step's write.
          yield* seed(q.armBy(Loop.TICK, yield* Clock.currentTimeMillis));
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
   * result or a timed change, until `done` holds. No tick is held back, as `tick()` holds back all
   * but its own. A failed alarm goes on to the next, as a Durable Object's does; an eviction mid-
   * alarm loses what it had not committed, and the next alarm replays it. Fails if `limit` alarms
   * run out first, or if nothing is left to wake the object and `done` does not hold.
   */
  alarms(done: (() => boolean) | Effect.Effect<boolean, unknown, Env>, limit = 500) {
    const self = this;
    const finished = Effect.isEffect(done) ? done : Effect.sync(done);
    return Effect.gen(function* () {
      yield* self.forksLabeled();
      const queue = yield* Queue;
      for (let i = 0; i < limit; i++) {
        if (yield* finished) return;
        yield* self.results(queue);
        // A duplicate delivers the same alarm twice at once.
        const exit = yield* Effect.exit(
          self.duplicateAlarms
            ? Effect.asVoid(
                Effect.all([queue.runDue, Effect.andThen(self.results(queue), queue.runDue)], {
                  concurrency: "unbounded",
                }),
              )
            : Effect.asVoid(queue.runDue),
        );
        if (Exit.isFailure(exit)) {
          const defect = Result.getOrUndefined(Cause.findDefect(exit.cause));
          if (defect instanceof Evicted) {
            self.evictions += 1;
            if (self.replayDelay > 0) yield* TestClock.adjust(self.replayDelay);
            continue;
          }
          if (defect !== undefined) return yield* Effect.failCause(exit.cause);
        }
        // The alarm after an eviction replayed it: a call it did not repeat is not let through.
        self.untolerate();
        yield* self.invariants();
        const now = yield* Clock.currentTimeMillis;
        const next = [
          Option.getOrUndefined(yield* queue.nextAlarm),
          ...self.scheduled.map(([at]) => at),
          ...self.rebase.completions.map((c) => c.at),
        ].filter((at): at is number => at !== undefined);
        if (next.length === 0) {
          if (yield* finished) return;
          return yield* Effect.die(new Error("nothing left to wake the object, and not done"));
        }
        yield* TestClock.setTime(Math.max(now, Math.min(...next)));
      }
      if (yield* finished) return;
      return yield* Effect.die(new Error(`not done after ${limit} alarms`));
    });
  }

  /**
   * Alarms until the repo is quiet: no run, no write, no job result or timed change to come, and
   * two ticks done since it last was not.
   */
  quiet(limit = 2_000) {
    const self = this;
    let quietSince = -1;
    return self.alarms(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const store = yield* RepoStore;
        const ticks = Number(Option.getOrElse(yield* store.meta(Loop.META.ticksDone), () => "0"));
        // An ending marked is work left: the next tick finishes it, whenever it comes.
        const marked = (yield* store.labelRows).some((r) => r.label.endsWith(":ending"));
        const busy =
          (yield* q.runs).length > 0 ||
          (yield* q.outbox(1)).length > 0 ||
          self.rebase.completions.length > 0 ||
          self.scheduled.length > 0 ||
          marked;
        if (busy) quietSince = -1;
        else if (quietSince < 0) quietSince = ticks;
        return quietSince >= 0 && ticks >= quietSince + 2;
      }),
      limit,
    );
  }

  /**
   * An entry point, as a webhook or a callback calls it: an eviction in it is retried, as GitHub
   * and the sandbox deliver again what got no answer.
   */
  entry<A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    const self = this;
    return Effect.gen(function* () {
      for (;;) {
        const exit = yield* Effect.exit(call);
        if (Exit.isSuccess(exit)) return exit.value;
        const defect = Result.getOrUndefined(Cause.findDefect(exit.cause));
        if (!(defect instanceof Evicted)) return yield* Effect.failCause(exit.cause);
        self.evictions += 1;
        self.untolerate();
      }
    });
  }

  /** A webhook: something changed on GitHub. */
  webhook() {
    return Effect.andThen(
      this.forksLabeled(),
      Effect.flatMap(Queue, (queue) => this.entry(queue.wake)),
    );
  }

  /**
   * A run whose fork PRs are queued as GitHub queues them with webhooks: on, and at its start,
   * the `labeled` delivery of each fork PR carrying the trigger, at its head and labelling's time.
   * For tests of what a queued fork does; a fork is never queued without webhooks.
   */
  withForksLabeled(): Run {
    this.config = { ...this.config, webhooks: true };
    this.forksToDeliver = true;
    return this;
  }
  private forksToDeliver = false;
  private forksLabeled() {
    const self = this;
    return Effect.gen(function* () {
      if (!self.forksToDeliver) return;
      self.forksToDeliver = false;
      for (const pr of self.gh.state.sortedPrs()) {
        if (!pr.isCrossRepository || !pr.labels.includes(TRIGGER)) continue;
        yield* self.labeled(pr.number, self.gh.state.head(pr.number));
      }
    });
  }

  /**
   * When `label` last changed on PR `pr` as `kind`, as its timeline shows it: the time a delivery
   * of that change carries. A test that delivers late takes it when the change is made.
   */
  labelTime(pr: PrNumber, kind: "labeled" | "unlabeled", label: string = TRIGGER) {
    return Effect.map(
      Clock.currentTimeMillis,
      (now) => this.gh.state.labelTime(pr, label, kind) ?? Math.floor(now / 1000) * 1000,
    );
  }

  /** GitHub's `label` webhook: a repo admin renamed `names[0]` to `names[1]`, or deleted it. */
  labelChanged(names: ReadonlyArray<string>) {
    return Effect.flatMap(Queue, (queue) => this.entry(queue.labelChanged(names)));
  }

  /** GitHub's `unlabeled` webhook: `label` came off PR `pr`, at `at`, by default its last time. */
  unlabeled(pr: PrNumber, label: string = TRIGGER, at?: number) {
    const self = this;
    return Effect.gen(function* () {
      const when = at ?? (yield* self.labelTime(pr, "unlabeled", label));
      const queue = yield* Queue;
      yield* self.entry(queue.unlabeled(pr, label, when));
    });
  }

  /** GitHub's `labeled` webhook: `label` went on PR `pr` at `head`, at `at`, by default its last time. */
  labeled(pr: PrNumber, head: string, label: string = TRIGGER, at?: number) {
    const self = this;
    return Effect.gen(function* () {
      const when = at ?? (yield* self.labelTime(pr, "labeled", label));
      const queue = yield* Queue;
      yield* self.entry(queue.labeled(pr, label, head, when));
    });
  }

  /**
   * What holds by construction after every step, checked as the driver runs: a PR is in one lane
   * at most; a lane's job runs on one of its lane's entries. An entry is known by its number alone,
   * as no PR has a stack's number here: the queue's read fails when one does, and this fake builds
   * none (`State.numbered`) but for the tests of that check.
   */
  invariants() {
    return Effect.gen(function* () {
      const lanes = yield* (yield* RepoStore).lanes;
      const q = yield* QueueStore;
      const seen = new Map<number, string>();
      for (const { trunk, lane } of lanes) {
        for (const e of lane.entries) {
          const other = seen.get(e.number);
          if (other !== undefined) {
            return yield* Effect.die(
              new Error(`#${e.number} is in ${other} and ${trunk}: one number is one unit`),
            );
          }
          seen.set(e.number, trunk);
        }
      }
      for (const trunk of yield* q.runs) {
        const run = Option.getOrUndefined(yield* q.run(trunk)) as
          | { kind: string; unit?: { number: number } }
          | undefined;
        if (run?.kind !== "job" || run.unit === undefined) continue;
        if (seen.get(run.unit.number) !== trunk) {
          return yield* Effect.die(new Error(`${trunk} runs #${run.unit.number}, not its own`));
        }
      }
    });
  }

  /** The job results due by now, handed to the queue as a job's callback does; and timed changes. */
  results(queue: Queue["Service"]) {
    const self = this;
    return Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      // In time order, the order they were set in on a tie: a replay past several runs them as
      // they would have run.
      const due = self.scheduled.filter(([at]) => at <= now).sort(([a], [b]) => a - b);
      for (const entry of due) self.scheduled.splice(self.scheduled.indexOf(entry), 1);
      for (const [, change] of due) {
        const effect = change(self.gh.state);
        if (Effect.isEffect(effect)) yield* Effect.orDie(effect);
      }
      const through = jobsThrough.current;
      if (through !== undefined) return yield* through.results(self, queue);
      // A callback the object was evicted in is delivered again, as the sandbox retries it.
      for (const c of self.rebase.completions.filter((c) => c.at <= now)) {
        // A run whose agent the provider would not run has its count taken back as its result is
        // delivered; one that cannot be is delivered again, later.
        if (c.result.kind === "error" && c.result.agentUnavailable !== null) {
          const back = yield* Effect.result(
            self.rebase.runs.takenBack(scriptRun(c.id), c.private ?? false, "not run"),
          );
          if (back._tag === "Failure") {
            // As a runner brings an unacked delivery again, a minute on.
            self.rebase.completions = self.rebase.completions.map((d) =>
              d === c ? { ...d, at: now + 60_000 } : d,
            );
            continue;
          }
        }
        yield* self.entry(queue.jobFinished(c.id, self.rebase.delivered(c)));
        self.rebase.completions = self.rebase.completions.filter((d) => d !== c);
      }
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

  /** Each exit's PR and its id, oldest first. */
  exitIds() {
    return Effect.map(this.exitRecords(), (es) => es.map((e) => [e.pr, e.id] as const));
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
