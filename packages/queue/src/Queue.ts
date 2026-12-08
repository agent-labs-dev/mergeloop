// The scheduler of one repo's queue: what its Durable Object calls. Steps run one at a time, the
// earliest due wakeup first; each commits what it decided in one transaction, then makes its
// GitHub writes. Entry points other than a step (a webhook, a job's result) only record what
// they were told and set a wakeup: they never touch a lane.
import type { RepoName } from "@mergeloop/core";
import type { GitHubError } from "@mergeloop/github";
import { QueueStore, RepoStore, type StoreError } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  type LoopEnv,
  type LoopError,
  laneFailed,
  laneStep,
  type StepResult,
  TICK,
  tickStep,
  wakeStep,
} from "./Loop.ts";
import { deliver } from "./Outbox.ts";
import type { JobResult, Sandbox, SandboxError } from "./Sandbox.ts";
import { type Analytics, QueueConfig, type RepoStatus } from "./Seams.ts";
import { Pending } from "./Step.ts";

/** The wakeup that only has the outbox delivered: set when a delivery failed. */
export const OUTBOX = "outbox";
/**
 * The wakeups entry points set: a webhook's, and a job result's. Their own keys, never one a
 * step runs for, so a step that commits while one arrives cannot take it.
 */
export const WAKE = "wake";
export const RESULTS = "results";

/** What a step ran for, and what it did. */
export interface StepReport {
  readonly key: string;
  readonly result: StepResult;
}

/** A step failed: nothing it decided was committed, or its GitHub writes are yet to be made. */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  key: Schema.String,
  error: Schema.Defect(),
}) {
  /** The failure itself, as the step raised it. */
  get failure(): LoopError | GitHubError | SandboxError | StoreError {
    return this.error as LoopError | GitHubError | SandboxError | StoreError;
  }
}

export type QueueEnv = LoopEnv | Sandbox | RepoStatus | Analytics;

export class Queue extends Context.Service<
  Queue,
  {
    /**
     * Delivers what the outbox holds, then runs the earliest due step, if one is: what an alarm
     * does, a step at a time. `None` when nothing is due.
     */
    readonly step: Effect.Effect<Option.Option<StepReport>, StepFailed>;
    /** Runs every due step, one after the other, until none is due: the alarm handler. */
    readonly runDue: Effect.Effect<ReadonlyArray<StepReport>, StepFailed>;
    /** When the object's alarm goes off next: the earliest wakeup. */
    readonly nextAlarm: Effect.Effect<Option.Option<number>, StoreError>;
    /**
     * Something changed on GitHub, as a webhook tells: the tick runs now, and a job waiting for
     * its checks reads them now, as the Rust's `Wakers` cut the waits short.
     */
    readonly wake: Effect.Effect<void, StoreError>;
    /** The sandbox job `id` reported: its lane reads the result at its next step. */
    readonly jobFinished: (id: string, result: JobResult) => Effect.Effect<void, StoreError>;
  }
>()("@mergeloop/queue/Queue") {
  static readonly layer = (repo: RepoName): Layer.Layer<Queue, never, QueueEnv> =>
    Layer.effect(
      Queue,
      Effect.gen(function* () {
        const context = yield* Effect.context<QueueEnv>();
        const provide = <A, E>(self: Effect.Effect<A, E, QueueEnv>) =>
          Effect.provideContext(self, context);
        const q = yield* QueueStore;
        const store = yield* RepoStore;
        // One step at a time: an alarm and a request of the same object interleave at awaits.
        const serial = yield* Semaphore.make(1);

        const delivered = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const done = yield* deliver(repo).pipe(
            Effect.tapError(() =>
              Effect.flatMap(QueueConfig, (c) => q.armBy(OUTBOX, now + Duration.toMillis(c.poll))),
            ),
          );
          if (done) yield* q.disarm(OUTBOX);
          else yield* q.armBy(OUTBOX, now + 15_000);
        });

        const step = Effect.gen(function* () {
          yield* delivered.pipe(Effect.mapError((error) => new StepFailed({ key: OUTBOX, error })));
          const now = yield* Clock.currentTimeMillis;
          const wakeups = yield* q.wakeups.pipe(
            Effect.mapError((error) => new StepFailed({ key: "", error })),
          );
          const due = wakeups.find((w) => w.at <= now);
          if (due === undefined) return Option.none<StepReport>();
          const seq = Number(
            Option.getOrElse(yield* store.meta("steps").pipe(Effect.orDie), () => "0"),
          );
          const p = new Pending(`${due.key}@${seq}`, now);
          p.setMeta("steps", String(seq + 1));
          const consumed = Option.some([due.key, due.at] as const);
          const ran: Effect.Effect<StepResult, LoopError, LoopEnv> =
            due.key === TICK
              ? tickStep(repo, p)
              : due.key.startsWith("lane:")
                ? laneStep(repo, due.key.slice("lane:".length), p)
                : due.key === WAKE || due.key === RESULTS
                  ? wakeStep(p, due.key === WAKE)
                  : Effect.succeed("idle" as const);
          const outcome = yield* Effect.result(ran);
          if (outcome._tag === "Success") {
            yield* p
              .commit(consumed)
              .pipe(Effect.mapError((error) => new StepFailed({ key: due.key, error })));
            yield* delivered.pipe(
              Effect.mapError((error) => new StepFailed({ key: due.key, error })),
            );
            return Option.some({ key: due.key, result: outcome.success });
          }
          const error = outcome.failure;
          // A step that failed commits only where it goes next, as the Rust's tick that failed
          // waits for the next.
          const failed = new Pending(`${due.key}@${seq}`, now);
          failed.setMeta("steps", String(seq + 1));
          let stands = true;
          if (error._tag === "GitHubRateLimited") {
            // A webhook would only fail the same way: nothing runs before the limit lifts.
            const until = Math.max(now, DateTime.toEpochMillis(error.until));
            for (const w of wakeups)
              if (w.at < until) yield* q.arm(w.key, until).pipe(Effect.orDie);
            failed.arm(due.key, until);
          } else if (due.key === TICK) {
            const poll = (yield* QueueConfig).poll;
            failed.arm(TICK, now + Duration.toMillis(poll));
          } else if (due.key.startsWith("lane:")) {
            stands = yield* laneFailed(due.key.slice("lane:".length), error, failed).pipe(
              Effect.orDie,
            );
          }
          yield* failed.commit(consumed).pipe(Effect.orDie);
          if (!stands) return Option.some({ key: due.key, result: "continue" as const });
          return yield* new StepFailed({ key: due.key, error });
        });

        const serialStep = Semaphore.withPermit(serial, step);
        const runDue = Effect.gen(function* () {
          const reports: Array<StepReport> = [];
          for (;;) {
            const report = yield* serialStep;
            if (Option.isNone(report)) return reports;
            reports.push(report.value);
          }
        });

        return Queue.of({
          step: provide(serialStep),
          runDue: provide(runDue),
          nextAlarm: q.nextWakeup,
          wake: Effect.flatMap(Clock.currentTimeMillis, (now) => q.armBy(WAKE, now)),
          jobFinished: (id, result) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* store.transaction(
                Effect.gen(function* () {
                  const job = yield* q.job(id);
                  if (Option.isNone(job)) return;
                  if (yield* q.finishJob(id, result, now)) yield* q.armBy(RESULTS, now);
                }),
              );
            }),
        });
      }),
    );
}
