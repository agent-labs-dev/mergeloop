// The scheduler of one repo's queue: what its Durable Object calls. Steps run one at a time, the
// earliest due wakeup first; each commits what it decided in one transaction (a tick, one per
// trunk), then makes its GitHub writes. Entry points other than a step (a webhook, a job's result)
// only record what they were told and set a wakeup of their own: they never touch a lane.
//
// Its rules:
// - GitHub's rate limit is the repo's: `rate_limit_until` in meta, written by what hit it. Until
//   then nothing runs, nothing is delivered, and the alarm is no sooner.
// - A lane reads nothing while one of its critical writes, or one of the repo's, is undelivered:
//   its step waits for the write's next try. A tick waits for every lane's.
// - An alarm does at most `QueueConfig.stepBudget` steps and about `callBudget` GitHub calls, a
//   Worker invocation's subrequests being about 1,000; the rest stays due, for the next alarm.
import type { RepoName } from "@mergeloop/core";
import { GitHub, type GitHubError } from "@mergeloop/github";
import { QueueStore, RepoStore, type StoreError } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  type LoopEnv,
  type LoopError,
  laneFailed,
  laneStep,
  META,
  metaNumber,
  QueueFailed,
  type StepResult,
  TICK,
  tickStep,
  wakeStep,
} from "./Loop.ts";
import { deliver, nextWrite } from "./Outbox.ts";
import type { LaneRun } from "./Run.ts";
import type { JobResult, SandboxError } from "./Sandbox.ts";
import { QueueConfig } from "./Seams.ts";
import { Pending } from "./Step.ts";

/** The wakeup that has the outbox delivered when a write's next try comes. */
export const OUTBOX = "outbox";
/**
 * The wakeups entry points set: a webhook's, and a job result's. Their own keys, never one a
 * step runs for, so a step that commits while one arrives cannot take it.
 */
export const WAKE = "wake";
export const RESULTS = "results";

/** How soon a step that a critical write holds looks again, at the least. */
const BLOCKED_RETRY = 1_000;
/** How soon a failed entry point's wakeup runs again. */
const WAKE_RETRY = 15_000;

/** What a step ran for, and what it did. */
export interface StepReport {
  readonly key: string;
  readonly result: StepResult | "blocked";
}

/** A step failed: its writes were not committed, or a trunk of a tick failed. */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  key: Schema.String,
  error: Schema.Defect(),
}) {
  /** The failure itself, as the step raised it. */
  get failure(): LoopError | GitHubError | SandboxError | StoreError {
    return this.error as LoopError | GitHubError | SandboxError | StoreError;
  }
}

export type QueueEnv = LoopEnv;

export class Queue extends Context.Service<
  Queue,
  {
    /**
     * Delivers what the outbox holds, then runs the earliest due step, if one is: what an alarm
     * does, a step at a time. `None` when nothing is due. `except` holds wakeups back: a test
     * driver's, which runs one tick at a time.
     */
    readonly step: (
      except?: ReadonlyArray<string>,
    ) => Effect.Effect<Option.Option<StepReport>, StepFailed>;
    /** Runs the due steps, one after the other, within the alarm's budget: the alarm handler. */
    readonly runDue: Effect.Effect<ReadonlyArray<StepReport>, StepFailed>;
    /** When the object's alarm goes off next: the earliest wakeup, not before a rate limit lifts. */
    readonly nextAlarm: Effect.Effect<Option.Option<number>, StoreError>;
    /**
     * Something changed on GitHub, as a webhook tells: the tick runs soon, and a job waiting on a
     * poll reads now, as the Rust's `Wakers` cut the waits short.
     */
    readonly wake: Effect.Effect<void, StoreError>;
    /** The sandbox job `id` reported: its lane reads the result at its next step. */
    readonly jobFinished: (id: string, result: JobResult) => Effect.Effect<void, StoreError>;
    /** How many GitHub calls the steps made: what the alarm's budget counts. */
    readonly calls: Effect.Effect<number>;
  }
>()("@mergeloop/queue/Queue") {
  static readonly layer = (repo: RepoName): Layer.Layer<Queue, never, QueueEnv> =>
    Layer.effect(
      Queue,
      Effect.gen(function* () {
        const base = yield* Effect.context<QueueEnv>();
        const q = yield* QueueStore;
        const store = yield* RepoStore;
        // One step at a time: an alarm and a request of the same object interleave at awaits.
        const serial = yield* Semaphore.make(1);
        // GitHub as the steps see it, each call counted for the alarm's budget.
        let calls = 0;
        const gh = Context.get(base, GitHub);
        const counted: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(gh)) {
          counted[name] =
            typeof value === "function"
              ? (...args: ReadonlyArray<unknown>) =>
                  Effect.suspend(() => {
                    calls += 1;
                    return (value as (...a: ReadonlyArray<unknown>) => Effect.Effect<unknown>)(
                      ...args,
                    );
                  })
              : value;
        }
        const context = Context.add(base, GitHub, counted as unknown as GitHub["Service"]);
        const provide = <A, E>(self: Effect.Effect<A, E, QueueEnv>) =>
          Effect.provideContext(self, context);

        const rateLimitedUntil = metaNumber(META.rateLimitUntil);
        const failure = (key: string) => (error: unknown) => new StepFailed({ key, error });

        /** Makes what writes are due, and sees to what the delivery hit. */
        const delivered = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const done = yield* deliver(repo);
          if (Option.isSome(done.rateLimited)) {
            yield* store.setMeta(META.rateLimitUntil, String(done.rateLimited.value));
          }
          for (const given of done.givenUp) {
            const p = new Pending(`write@${now}/${given.pr}`, now);
            const error = new QueueFailed({ reason: given.reason });
            if (Option.isSome(given.trunk)) {
              const trunk = given.trunk.value;
              const run = Option.getOrUndefined(yield* p.run(trunk)) as LaneRun | undefined;
              if (run?.kind === "job" && run.unit.number === given.pr) {
                yield* laneFailed(trunk, error, p);
              } else {
                p.noteFailing(trunk, given.pr);
              }
            }
            yield* p.commit(Option.none());
          }
          const next = yield* nextWrite();
          if (Option.isSome(next)) yield* q.arm(OUTBOX, Math.max(now, next.value));
          else yield* q.disarm(OUTBOX);
        });

        const step = (except: ReadonlyArray<string> = []) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (now < (yield* rateLimitedUntil.pipe(Effect.mapError(failure(""))))) {
              return Option.none<StepReport>();
            }
            yield* delivered.pipe(Effect.mapError(failure(OUTBOX)));
            if (now < (yield* rateLimitedUntil.pipe(Effect.mapError(failure(OUTBOX))))) {
              return Option.none<StepReport>();
            }
            const wakeups = yield* q.wakeups.pipe(Effect.mapError(failure("")));
            const due = wakeups.find((w) => w.at <= now && !except.includes(w.key));
            if (due === undefined) return Option.none<StepReport>();
            const consumed = [due.key, due.at] as const;
            const seq = yield* metaNumber(META.steps).pipe(Effect.mapError(failure(due.key)));

            // A lane reads nothing that an undelivered critical write changes.
            const lane = due.key.startsWith("lane:")
              ? Option.some(due.key.slice("lane:".length))
              : Option.none<string>();
            if (due.key === TICK || Option.isSome(lane)) {
              const blocked = yield* q
                .criticalPending(lane)
                .pipe(Effect.mapError(failure(due.key)));
              if (Option.isSome(blocked)) {
                const wait = new Pending(`${due.key}@${seq}`, now);
                wait.arm(due.key, Math.max(blocked.value, now + BLOCKED_RETRY));
                yield* wait.commit(Option.some(consumed)).pipe(Effect.mapError(failure(due.key)));
                return Option.some<StepReport>({ key: due.key, result: "blocked" });
              }
            }

            if (due.key === TICK) {
              const ran = yield* Effect.result(tickStep(repo, consumed, seq, now));
              if (Result.isSuccess(ran)) {
                yield* delivered.pipe(Effect.mapError(failure(due.key)));
                const first = ran.success[0];
                if (first !== undefined) {
                  yield* limited(first[1], now);
                  return yield* new StepFailed({ key: `${due.key}:${first[0]}`, error: first[1] });
                }
                return Option.some<StepReport>({ key: due.key, result: "idle" });
              }
              const failed = new Pending(`${due.key}@${seq}`, now);
              failed.setMeta(META.steps, String(seq + 1));
              if (ran.failure._tag === "GitHubRateLimited") {
                yield* limited(ran.failure, now);
              } else {
                failed.arm(TICK, now + Duration.toMillis((yield* QueueConfig).poll));
                yield* failed.commit(Option.some(consumed)).pipe(Effect.mapError(failure(due.key)));
              }
              return yield* new StepFailed({ key: due.key, error: ran.failure });
            }

            const p = new Pending(`${due.key}@${seq}`, now);
            p.setMeta(META.steps, String(seq + 1));
            const ran: Effect.Effect<StepResult, LoopError, LoopEnv> = Option.isSome(lane)
              ? laneStep(repo, lane.value, p)
              : due.key === WAKE || due.key === RESULTS
                ? wakeStep(p, due.key === WAKE)
                : Effect.succeed("idle" as const);
            const outcome = yield* Effect.result(ran);
            if (Result.isSuccess(outcome)) {
              yield* p.commit(Option.some(consumed)).pipe(Effect.mapError(failure(due.key)));
              yield* delivered.pipe(Effect.mapError(failure(due.key)));
              return Option.some<StepReport>({ key: due.key, result: outcome.success });
            }
            const error = outcome.failure;
            // A step that failed commits only where it goes next, as the Rust's tick that failed
            // waits for the next.
            const failed = new Pending(`${due.key}@${seq}`, now);
            failed.setMeta(META.steps, String(seq + 1));
            if (error._tag === "GitHubRateLimited") {
              // The wakeup stays due, for when the limit lifts.
              yield* limited(error, now);
              return yield* new StepFailed({ key: due.key, error });
            }
            let stands = true;
            if (Option.isSome(lane)) {
              stands = yield* laneFailed(lane.value, error, failed).pipe(
                Effect.mapError(failure(due.key)),
              );
            } else {
              failed.arm(due.key, now + WAKE_RETRY);
            }
            yield* failed.commit(Option.some(consumed)).pipe(Effect.mapError(failure(due.key)));
            if (!stands) return Option.some<StepReport>({ key: due.key, result: "continue" });
            return yield* new StepFailed({ key: due.key, error });
          });

        /** The repo's rate limit, as `error` says it is used up. */
        const limited = (error: LoopError, now: number) =>
          error._tag === "GitHubRateLimited"
            ? Effect.gen(function* () {
                const until = Math.max(now, DateTime.toEpochMillis(error.until));
                yield* store
                  .setMeta(META.rateLimitUntil, String(until))
                  .pipe(Effect.mapError(failure(TICK)));
              })
            : Effect.void;

        const serialStep = (except?: ReadonlyArray<string>) =>
          provide(Semaphore.withPermit(serial, step(except)));

        return Queue.of({
          step: serialStep,
          runDue: Effect.gen(function* () {
            const reports: Array<StepReport> = [];
            const start = calls;
            const config = Context.get(context, QueueConfig);
            while (reports.length < config.stepBudget && calls - start < config.callBudget) {
              const report = yield* serialStep();
              if (Option.isNone(report)) break;
              reports.push(report.value);
            }
            return reports;
          }),
          nextAlarm: Effect.gen(function* () {
            const next = yield* q.nextWakeup;
            const until = yield* Effect.provideService(rateLimitedUntil, RepoStore, store);
            return Option.map(next, (at) => Math.max(at, until));
          }),
          wake: Effect.flatMap(Clock.currentTimeMillis, (now) => q.armBy(WAKE, now)),
          jobFinished: (id, result) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* store.transaction(
                Effect.gen(function* () {
                  // A job never recorded, or finished, as at its deadline: its result is refused.
                  if (yield* q.finishJob(id, result, now)) yield* q.armBy(RESULTS, now);
                }),
              );
            }),
          calls: Effect.sync(() => calls),
        });
      }),
    );
}
