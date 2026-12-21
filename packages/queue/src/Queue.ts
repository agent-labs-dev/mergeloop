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
// - Nothing waits on the outbox: a PR's membership labels are written by the step that decides
//   them, before it commits, as the Rust writes them before it saves.
// - An alarm makes at most `QueueConfig.writeBudget` writes, shared by all its deliveries, and a
//   step that fails does not end it: the alarm fails at its end, with the first failure.
// - An alarm does at most `QueueConfig.stepBudget` steps and about `callBudget` GitHub calls,
//   bounded well under an invocation's 10,000 subrequests on Workers Paid
//   (`GITHUB_REQUESTS_PER_ALARM` in the server); the rest stays due, for the next alarm.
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
import { stoppingOf } from "./Prep.ts";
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

/**
 * Several failures of one alarm, as one: the first the queue could not record, if any, else the
 * first the tick met the queue's own defect with (`QueueFailed`), which the alarm counts as
 * failing, else the first. The alarm counts as having run only if every failure in it was
 * recorded, so no fold of them may hide an unrecorded one behind another (`runDue` over its
 * wakeups, a tick over its trunks and its delivery).
 */
export const oneFailure = (failures: ReadonlyArray<StepFailed>): StepFailed | undefined =>
  failures.find((f) => !f.recorded) ??
  failures.find(
    (f) => f.failure?._tag === "QueueFailed" && (f.key === TICK || f.key.startsWith(`${TICK}:`)),
  ) ??
  failures[0];

/** What a step ran for, and what it did. */
export interface StepReport {
  readonly key: string;
  readonly result: StepResult;
}

/**
 * A step failed: its writes were not committed, or a part of a tick failed. `key` is the wakeup
 * it ran for, `${TICK}:<part>` for a part of a tick, or `""` when it failed before a wakeup was
 * picked: reading the store, or delivering. `recorded` is whether the queue committed what follows
 * the failure (the wakeup set again, a lane's failure counted, a rate limit kept): a step whose
 * read or commit itself failed names its wakeup, and recorded nothing.
 */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  key: Schema.String,
  error: Schema.Defect(),
  recorded: Schema.Boolean,
  /**
   * On an alarm's one failure (`runDue`): the wakeups whose steps ran in it, clean or failed, the
   * tick's parts as the tick. So the one failure reported hides no step that ran beside it.
   */
  ran: Schema.optionalKey(Schema.Array(Schema.String)),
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
    /**
     * The sandbox runs job `id` again (a merge, after a rebase that ran out of time): the job may
     * take until `until`, in unix milliseconds, before its lane takes it for lost. Never shortens
     * its deadline; a job never recorded, or finished, is no matter.
     */
    readonly jobExtended: (id: string, until: number) => Effect.Effect<void, StoreError>;
    /**
     * What a sandbox job told of PR `pr`, recorded on its history once for `key`: each event under
     * its place in the list, in one transaction, so a delivery taken again records none twice.
     * Nothing else changes; no call to GitHub.
     */
    readonly jobEvents: (
      pr: PrNumber,
      events: ReadonlyArray<{ readonly kind: string; readonly message: string }>,
      key: string,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Sandbox job `id`'s sandbox is about to be asked `asked`, a requester's id, or nothing was
     * sent after all (none): recorded before the ask is sent, so a start replayed after its answer
     * was lost knows the sandbox may hold it, and as which request. A job finished is no matter.
     */
    readonly jobAsked: (id: string, asked: string | undefined) => Effect.Effect<void, StoreError>;
    /**
     * Job `id`'s stack run writes its record, only over `version` (0: none yet): whether it did.
     * The run's own; the queue keeps it beside the job's row.
     */
    readonly stackRecordWritten: (
      id: string,
      version: number,
      next: { readonly version: number; readonly settled: boolean; readonly record: unknown },
    ) => Effect.Effect<boolean, StoreError>;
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
        // A read or a commit of the step's that failed: nothing of the failure was recorded.
        const failure = (key: string) => (error: unknown) =>
          new StepFailed({ key, error, recorded: false });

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
              const ran = yield* Effect.result(tickStep(repo, consumed, seq, now));
              if (Result.isSuccess(ran)) {
                // A trunk's limit committed with the tick: nothing is delivered under it.
                const delivery = yield* Effect.result(
                  delivered(budget).pipe(Effect.mapError(failure(due.key))),
                );
                // Each trunk's failure committed with the tick; the delivery after it did not.
                const folded = oneFailure([
                  ...ran.success.map(
                    ([trunk, error]) =>
                      new StepFailed({ key: `${due.key}:${trunk}`, error, recorded: true }),
                  ),
                  ...(Result.isFailure(delivery) ? [delivery.failure] : []),
                ]);
                if (folded !== undefined) return yield* folded;
                return Option.some<StepReport>({ key: due.key, result: "idle" });
              }
              const failed = new Pending(`${due.key}@${seq}`, now);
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
              return yield* new StepFailed({ key: due.key, error: ran.failure, recorded: true });
            }

            const p = new Pending(`${due.key}@${seq}`, now);
            p.setMeta(META.steps, String(seq + 1));
            // What it reads of the results, it takes their wakeup for only if no result came since.
            if (due.key === RESULTS) {
              const generation = yield* metaNumber(META.results).pipe(
                Effect.mapError(failure(due.key)),
              );
              p.consumeOnlyAt(META.results, generation);
            }
            const ran: Effect.Effect<StepResult, LoopError, LoopEnv> = Option.isSome(lane)
              ? laneStep(repo, lane.value, p)
              : due.key === WAKE || due.key === RESULTS
                ? wakeStep(p, due.key === WAKE)
                : Effect.succeed("idle" as const);
            const outcome = yield* Effect.result(ran);
            if (Result.isSuccess(outcome)) {
              yield* p.commit(Option.some(consumed)).pipe(Effect.mapError(failure(due.key)));
              yield* delivered(budget).pipe(Effect.mapError(failure(due.key)));
              return Option.some<StepReport>({ key: due.key, result: outcome.success });
            }
            const error = outcome.failure;
            // A step that failed commits only where it goes next, as the Rust's tick that failed
            // waits for the next.
            const failed = new Pending(`${due.key}@${seq}`, now);
            failed.setMeta(META.steps, String(seq + 1));
            if (error._tag === "GitHubRateLimited") {
              // The wakeup stays due, for when the limit lifts, which commits with the failure.
              failed.limitUntil(Math.max(now, DateTime.toEpochMillis(error.until)));
              yield* failed.commit(Option.none()).pipe(Effect.mapError(failure(due.key)));
              return yield* new StepFailed({ key: due.key, error, recorded: true });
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
            return yield* new StepFailed({ key: due.key, error, recorded: true });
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
            // it, and the alarm fails at its end. A failure before any wakeup is picked ends it:
            // the next step would meet it again. Every failure is kept: the alarm's is recorded
            // only if all were, so one the queue could not record is never hidden by another.
            const failed: Array<string> = [];
            const failures: Array<StepFailed> = [];
            let ran = 0;
            while (ran < config.stepBudget && calls - start < config.callBudget) {
              ran += 1;
              const report = yield* Effect.result(serialStep(failed, budget));
              if (Result.isFailure(report)) {
                failures.push(report.failure);
                const key = report.failure.key;
                if (key === "") break;
                failed.push(key.startsWith(`${TICK}:`) ? TICK : key);
                continue;
              }
              if (Option.isNone(report.success)) break;
              reports.push(report.success.value);
            }
            const answer = oneFailure(failures);
            if (answer !== undefined)
              return yield* new StepFailed({
                key: answer.key,
                error: answer.error,
                recorded: answer.recorded,
                ran: [...reports.map((r) => r.key), ...failed],
              });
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
          // The lane's alarm at the old deadline finds the job not yet due, and is set again at the
          // new one. A job beside the lane asked to stop has given way to its stop's row, which
          // holds its PR while the run may go on: the run's more time is the row's.
          jobExtended: (id, until) =>
            store.transaction(
              Effect.gen(function* () {
                if (!(yield* q.extendJob(id, until))) yield* q.extendJob(stoppingOf(id), until);
              }),
            ),
          jobEvents: (pr, events, key) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* store.transaction(
                Effect.forEach(
                  events,
                  (e, i) => store.record(pr, e.kind, e.message, now, `${key}#${i}`),
                  { discard: true },
                ),
              );
            }),
          jobAsked: (id, asked) => Effect.asVoid(store.transaction(q.markAsked(id, asked))),
          stackRecordWritten: (id, version, next) =>
            store.transaction(q.writeStackRecord(id, version, next)),
          calls: Effect.sync(() => calls),
        });
      }),
    );
}
