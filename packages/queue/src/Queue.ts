// The scheduler of one repo's queue: what its Durable Object calls. Steps run one at a time, the
// earliest due wakeup first; each commits what it decided in one transaction (a tick, one per
// trunk), then makes its GitHub writes. Entry points other than a step (a webhook, a job's result)
// only record what they were told and set a wakeup of their own: they never touch a lane.
//
// Its rules:
// - Every write to the store is in a transaction: a step's commit, a delivery's outcome, an entry
//   point's record.
// - GitHub's rate limit is the repo's: `rate_limit_until` in meta, written in the transaction of
//   what hit it, a step's or a delivery's. Until then nothing runs, nothing is delivered, and the
//   alarm is no sooner.
// - Nothing waits on the outbox: a PR's labels, comments and billing count go out after the
//   commit that decided them, and every step reads GitHub as decided (`Labels.ts`).
// - An alarm makes at most `QueueConfig.writeBudget` writes, shared by all its deliveries, and a
//   step that fails does not end it: the alarm fails at its end, with the first failure.
// - An alarm does at most `QueueConfig.stepBudget` steps and about `callBudget` GitHub calls, a
//   Worker invocation's subrequests being about 1,000; the rest stays due, for the next alarm.
import { type PrNumber, RepoConfig, type RepoName } from "@mergeloop/core";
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
import { asDecided, LabelReads, Reads } from "./Labels.ts";
import {
  LABEL_QUIET,
  type LoopEnv,
  type LoopError,
  laneFailed,
  laneStep,
  META,
  metaNumber,
  type StepResult,
  TICK,
  tickStep,
  wakeStep,
} from "./Loop.ts";
import { labelChangedKey } from "./Meta.ts";
import { type Budget, deliver } from "./Outbox.ts";
import type { JobResult, SandboxError } from "./Sandbox.ts";
import { QueueConfig } from "./Seams.ts";
import { Pending, runPrs, SetAside } from "./Step.ts";

/** The wakeup that has the outbox delivered when a write's next try comes. */
export const OUTBOX = "outbox";
/**
 * The wakeups entry points set: a webhook's, and a job result's. Their own keys, never one a
 * step runs for, so a step that commits while one arrives cannot take it.
 */
export const WAKE = "wake";
export const RESULTS = "results";

/**
 * Whether `label` may be a pin's: the trigger, as the last read of the repo named it, or any label
 * before a first read, which the read then sweeps. A retry mark's name never is.
 */
const isTrigger = (
  store: RepoStore["Service"],
  label: string,
): Effect.Effect<boolean, StoreError> =>
  Effect.map(store.meta(META.trigger), (trigger) =>
    RepoConfig.isRetryMark(label)
      ? false
      : Option.match(trigger, { onNone: () => true, onSome: (t) => t === label }),
  );

/** How soon a failed entry point's wakeup runs again. */
const WAKE_RETRY = 15_000;

/** What a step ran for, and what it did. */
export interface StepReport {
  readonly key: string;
  readonly result: StepResult;
}

/**
 * A step failed: its writes were not committed, or a part of a tick failed. `key` is the wakeup
 * it ran for, `${TICK}:<part>` for a part of a tick, or `""` when it failed before a wakeup was
 * picked: reading the store, or delivering.
 */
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
    /**
     * A person put `label` on fork PR `pr` at `head`, at `at`, as GitHub's `labeled` webhook tells:
     * the head a maintainer queued, Rust's `set_label_head` from `webhook.rs`. In one transaction,
     * with a wakeup; no call to GitHub. Only the trigger label, as the last read of the repo's
     * config named it, is recorded, and only when its labelling is later than the one recorded:
     * a delivery out of order never replaces a newer one. Two of one time at two heads leave a pin
     * of no head, which never stands.
     *
     * The caller's contract: call it for a fork PR's every `labeled` delivery, and `unlabeled` for
     * every `unlabeled` one; pass as `at` the payload's `pull_request.updated_at`, in milliseconds,
     * which this takes for the labelling's `createdAt` on the PR's timeline; and never write the
     * table otherwise. Whether a pin stands is asked of the timeline before it counts.
     */
    readonly labeled: (
      pr: PrNumber,
      label: string,
      head: string,
      at: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * `label` came off PR `pr` at `at`, as GitHub's `unlabeled` webhook tells: a pin of a labelling
     * no later than that is cleared. In one transaction, with a wakeup; no call to GitHub.
     */
    readonly unlabeled: (
      pr: PrNumber,
      label: string,
      at: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * A repo admin renamed or deleted labels, as GitHub's `label` webhook tells (`edited` with a
     * new name: the old name and the new; `deleted`: the name). GitHub sends no `unlabeled` or
     * `labeled` for it, and a PR's past events take the label's new name: so no pin of any of
     * `names` stands after it, on any PR. In one transaction, with a wakeup; no call to GitHub.
     */
    readonly labelChanged: (names: ReadonlyArray<string>) => Effect.Effect<void, StoreError>;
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
        // The steps read GitHub as the queue decided it: its own label writes the outbox has not
        // made, or GitHub does not show yet, applied (`Labels.ts`). The outbox writes to GitHub.
        const reads = new Reads();
        const decided = yield* asDecided(counted as unknown as GitHub["Service"], reads);
        const steps = <A, E, R>(self: Effect.Effect<A, E, R>) =>
          self.pipe(
            Effect.provideService(GitHub, decided),
            Effect.provideService(LabelReads, reads),
          );

        const rateLimitedUntil = metaNumber(META.rateLimitUntil);
        const failure = (key: string) => (error: unknown) => new StepFailed({ key, error });

        /** Makes the writes that are due within `budget`, and arms the outbox for the rest. */
        const delivered = (budget: Budget) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            yield* deliver(repo, budget);
            yield* store.transaction(
              Effect.gen(function* () {
                const next = yield* q.nextWrite;
                if (Option.isSome(next)) yield* q.arm(OUTBOX, Math.max(now, next.value));
                else yield* q.disarm(OUTBOX);
              }),
            );
          });

        const step = (except: ReadonlyArray<string>, budget: Budget) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (now < (yield* rateLimitedUntil.pipe(Effect.mapError(failure(""))))) {
              return Option.none<StepReport>();
            }
            yield* delivered(budget).pipe(Effect.mapError(failure("")));
            if (now < (yield* rateLimitedUntil.pipe(Effect.mapError(failure(""))))) {
              return Option.none<StepReport>();
            }
            const wakeups = yield* q.wakeups.pipe(Effect.mapError(failure("")));
            // The outbox's wakeup is only a delivery: with the alarm's writes spent, it waits for
            // the next alarm, behind none of the steps due.
            const due = wakeups.find(
              (w) =>
                w.at <= now && !except.includes(w.key) && !(w.key === OUTBOX && budget.left <= 0),
            );
            if (due === undefined) return Option.none<StepReport>();
            const consumed = [due.key, due.at] as const;
            const seq = yield* metaNumber(META.steps).pipe(Effect.mapError(failure(due.key)));
            const lane = due.key.startsWith("lane:")
              ? Option.some(due.key.slice("lane:".length))
              : Option.none<string>();

            if (due.key === TICK) {
              const ran = yield* Effect.result(steps(tickStep(repo, consumed, seq, now)));
              if (Result.isSuccess(ran)) {
                // A trunk's limit committed with the tick: nothing is delivered under it.
                yield* delivered(budget).pipe(Effect.mapError(failure(due.key)));
                const first = ran.success[0];
                if (first !== undefined) {
                  return yield* new StepFailed({ key: `${due.key}:${first[0]}`, error: first[1] });
                }
                return Option.some<StepReport>({ key: due.key, result: "idle" });
              }
              const failed = new Pending(`${due.key}@${seq}`, now, reads);
              failed.setMeta(META.steps, String(seq + 1));
              // The tick began, failed or not: a webhook's tick keeps its gap from it.
              failed.setMeta(META.tickAt, String(now));
              if (ran.failure._tag === "GitHubRateLimited") {
                // The wakeup stays due, for when the limit lifts, which commits with the failure.
                failed.limitUntil(Math.max(now, DateTime.toEpochMillis(ran.failure.until)));
                yield* failed.commit(Option.none()).pipe(Effect.mapError(failure(due.key)));
              } else {
                failed.arm(TICK, now + Duration.toMillis((yield* QueueConfig).poll));
                yield* failed.commit(Option.some(consumed)).pipe(Effect.mapError(failure(due.key)));
              }
              return yield* new StepFailed({ key: due.key, error: ran.failure });
            }

            /**
             * The step, run with a fresh `Pending`; with `refused`, again without the PRs a check
             * of its commit set aside, which come back `WAKE_RETRY` on, as they were.
             */
            const attempt = (refused?: SetAside) =>
              Effect.gen(function* () {
                const p = new Pending(`${due.key}@${seq}`, now, reads, new Set(refused?.prs ?? []));
                p.setMeta(META.steps, String(seq + 1));
                if (refused !== undefined) {
                  p.setAsideFor(refused);
                  p.arm(due.key, now + WAKE_RETRY);
                }
                // What it reads of the results, it takes their wakeup for only if no result came
                // since.
                if (due.key === RESULTS) {
                  const generation = yield* metaNumber(META.results).pipe(
                    Effect.mapError(failure(due.key)),
                  );
                  p.consumeOnlyAt(META.results, generation);
                }
                const ran: Effect.Effect<StepResult, LoopError, LoopEnv> = steps(
                  Option.isSome(lane)
                    ? laneStep(repo, lane.value, p)
                    : due.key === WAKE || due.key === RESULTS
                      ? wakeStep(p, due.key === WAKE)
                      : Effect.succeed("idle" as const),
                );
                return [p, yield* Effect.result(ran)] as const;
              });
            let [p, outcome] = yield* attempt();
            if (Result.isSuccess(outcome)) {
              let committed = yield* Effect.result(p.commit(Option.some(consumed)));
              // Done again while its commit sets more PRs aside, each time without all of them.
              let refused: SetAside | undefined;
              while (Result.isFailure(committed) && committed.failure._tag === "SetAside") {
                const more = committed.failure;
                // A lane step refused for its run's own PRs fails, on main's clock (`laneFailed`):
                // no step of the run goes on without them.
                if (Option.isSome(lane)) {
                  const run = yield* q.run(lane.value).pipe(Effect.mapError(failure(due.key)));
                  if (runPrs(Option.getOrUndefined(run)).some((n) => more.prs.includes(n))) {
                    outcome = Result.fail(more);
                    break;
                  }
                }
                if (more.prs.every((n) => refused?.prs.includes(n) === true)) break;
                refused = SetAside.joined(refused, more);
                [p, outcome] = yield* attempt(refused);
                if (Result.isFailure(outcome)) break;
                committed = yield* Effect.result(p.commit(Option.some(consumed)));
              }
              if (Result.isSuccess(outcome)) {
                if (Result.isFailure(committed)) {
                  // A commit refused, by its checks or by the store, is the step's to run again,
                  // `WAKE_RETRY` on: never at once, as one refused for good would run each alarm.
                  const failed = new Pending(`${due.key}@${seq}`, now, reads);
                  failed.setMeta(META.steps, String(seq + 1));
                  failed.arm(due.key, now + WAKE_RETRY);
                  yield* failed
                    .commit(Option.some(consumed))
                    .pipe(Effect.mapError(failure(due.key)));
                  return yield* new StepFailed({ key: due.key, error: committed.failure });
                }
                yield* delivered(budget).pipe(Effect.mapError(failure(due.key)));
                return Option.some<StepReport>({ key: due.key, result: outcome.success });
              }
            }
            const error = outcome.failure;
            // A step that failed commits only where it goes next, as the Rust's tick that failed
            // waits for the next.
            const failed = new Pending(`${due.key}@${seq}`, now, reads);
            failed.setMeta(META.steps, String(seq + 1));
            if (error._tag === "GitHubRateLimited") {
              // The wakeup stays due, for when the limit lifts, which commits with the failure.
              failed.limitUntil(Math.max(now, DateTime.toEpochMillis(error.until)));
              yield* failed.commit(Option.none()).pipe(Effect.mapError(failure(due.key)));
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

        const writeBudget = () => ({ left: Context.get(context, QueueConfig).writeBudget });
        const serialStep = (except: ReadonlyArray<string> = [], budget: Budget = writeBudget()) =>
          provide(Semaphore.withPermit(serial, step(except, budget)));

        return Queue.of({
          step: serialStep,
          runDue: Effect.gen(function* () {
            const reports: Array<StepReport> = [];
            const start = calls;
            const config = Context.get(context, QueueConfig);
            // One budget of writes for the whole alarm, however many steps deliver.
            const budget = writeBudget();
            // A step that failed does not end the alarm: its wakeup is held back for the rest of
            // it, and the alarm fails at its end with the first failure. A failure before any
            // wakeup is picked ends it: the next step would meet it again.
            const failed: Array<string> = [];
            let first: StepFailed | undefined;
            let ran = 0;
            while (ran < config.stepBudget && calls - start < config.callBudget) {
              ran += 1;
              const report = yield* Effect.result(serialStep(failed, budget));
              if (Result.isFailure(report)) {
                first ??= report.failure;
                const key = report.failure.key;
                if (key === "") break;
                failed.push(key.startsWith(`${TICK}:`) ? TICK : key);
                continue;
              }
              if (Option.isNone(report.success)) break;
              reports.push(report.success.value);
            }
            if (first !== undefined) return yield* first;
            return reports;
          }),
          nextAlarm: Effect.gen(function* () {
            const next = yield* q.nextWakeup;
            const until = yield* Effect.provideService(rateLimitedUntil, RepoStore, store);
            return Option.map(next, (at) => Math.max(at, until));
          }),
          wake: Effect.flatMap(Clock.currentTimeMillis, (now) =>
            store.transaction(q.armBy(WAKE, now)),
          ),
          labeled: (pr, label, head, at) =>
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              store.transaction(
                Effect.gen(function* () {
                  // A delivery from before its label was renamed or deleted, late or replayed,
                  // puts back no pin `labelChanged` cleared.
                  const changed = yield* store.meta(labelChangedKey(label));
                  const after = Option.match(changed, {
                    onNone: () => true,
                    onSome: (u) => at > Number(u),
                  });
                  if (after && (yield* isTrigger(store, label))) {
                    const known = yield* store.labelling(pr, label);
                    // A head saved without its time is older than any delivery that has one.
                    const was = Option.flatMap(known, (k) => k.at);
                    if (Option.isNone(was) || at > was.value) {
                      yield* store.setLabelHead(pr, label, head, at);
                    } else if (at === was.value && Option.exists(known, (k) => head !== k.head)) {
                      // Two labellings of one time at two heads: neither is taken. The pin says
                      // so (no head), and a fork of it is dropped for it, never merged.
                      yield* store.setLabelHead(pr, label, "", at);
                    }
                  }
                  yield* q.armBy(WAKE, now);
                }),
              ),
            ),
          labelChanged: (names) =>
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              store.transaction(
                Effect.gen(function* () {
                  // Until `LABEL_QUIET` past now, so a clock behind GitHub's by that much still
                  // refuses every delivery of a labelling from before the change.
                  const until = now + Duration.toMillis(LABEL_QUIET);
                  for (const name of names) {
                    if (RepoConfig.isRetryMark(name)) continue;
                    yield* store.clearLabel(name);
                    const key = labelChangedKey(name);
                    const was = Number(Option.getOrElse(yield* store.meta(key), () => "0"));
                    yield* store.setMeta(key, String(Math.max(was, until)));
                  }
                  yield* q.armBy(WAKE, now);
                }),
              ),
            ),
          unlabeled: (pr, label, at) =>
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              store.transaction(
                Effect.gen(function* () {
                  if (yield* isTrigger(store, label)) {
                    const known = yield* store.labelling(pr, label);
                    if (
                      Option.isSome(known) &&
                      Option.match(known.value.at, { onNone: () => true, onSome: (t) => t <= at })
                    ) {
                      yield* store.clearLabelHead(pr, label);
                    }
                  }
                  yield* q.armBy(WAKE, now);
                }),
              ),
            ),
          jobFinished: (id, result) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* store.transaction(
                Effect.gen(function* () {
                  // A job never recorded, or finished, as at its deadline: its result is refused.
                  if (yield* q.finishJob(id, result, now)) {
                    // A job that reported ran, whether or not its start's step committed.
                    yield* q.jobStarted(id);
                    yield* q.armBy(RESULTS, now);
                    // A result is never left without a wakeup: a step reading the results may
                    // have read this one's absence already. As the Rust's `notify_one` leaves a
                    // permit for a waiter that is busy, each result advances a generation, and
                    // that step leaves the wakeup for the next, which reads the result at once.
                    const generation = yield* Effect.provideService(
                      metaNumber(META.results),
                      RepoStore,
                      store,
                    );
                    yield* store.setMeta(META.results, String(generation + 1));
                  }
                }),
              );
            }),
          calls: Effect.sync(() => calls),
        });
      }),
    );
}
