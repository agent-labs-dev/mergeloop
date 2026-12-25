// The queue's `Sandbox` over the job runners, as a repository's object builds it where the
// deployment's switch lets it (`MERGELOOP_SANDBOX`, `Runners.ts`): the requester's adapter
// (`@mergeloop/requester`) over the Sandbox's runners, reached through the object binding alone.
//
// - The runners: each job's object by its key, behind the requester's front, which binds the
//   queue's tag. A call the object answers with its own typed failure keeps it. A start sent whose
//   answer never came is unknown (`StartUnanswered`), asked again under the same job; any other
//   failure of the binding is the runner not reached (`RunnerUnavailable`), which the adapter
//   takes as transient.
// - What the adapter reads and writes besides: the PR's history in the object's own events, once
//   per key; a run's spend into the workspace database's runs (`Projection`), where billing reads
//   it; a queue job by what its request names, from the object's own store; its result and its
//   extension through the queue's door, as a delivery's facts are handed over.
// - A stack's run (`stackRun.ts`): its records in the object's own store, beside the job's row
//   (`stackRecordsOf`), written through the queue's door; each layer's job asked of the runners and
//   its delivery taken as one PR's are, by the layer's own requester id.
import type { Provider, Spend } from "@mergeloop/core";
import type { GitData, GitHub } from "@mergeloop/github";
import type { JobEvent } from "@mergeloop/protocol";
import {
  type JobResult,
  type Sandbox,
  SandboxError,
  type SandboxJob,
  SandboxNotYet,
} from "@mergeloop/queue";
import {
  ClaimOver,
  consumer,
  dispatch,
  type History,
  make as makeAdapter,
  type memoryJobLock,
  type Named,
  partsOf,
  type QueueJob,
  REFUSED,
  REQUESTER_TAG,
  RequestRefused,
  ReviewRequests,
  type ReviewStartDeps,
  type ReviewStore,
  type RunCounts,
  RunnerUnavailable,
  reviewConsumer,
  reviewStarts,
  type StackRecord,
  type StackRecords,
  StartUnanswered,
  settled,
} from "@mergeloop/requester";
import {
  AttemptClaimOver,
  keptOf,
  type QuestionAsk,
  type RunAsk,
  type reviewDeliveriesOf,
  type StartAnswer,
} from "@mergeloop/review";
import { Front, JobRunner } from "@mergeloop/sandbox";
import type { JobRunnerShape } from "@mergeloop/sandbox/runner-object";
import type { QueueStore } from "@mergeloop/store";
import type { Projection } from "@mergeloop/workspace";
import { shownOf } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** The runners' namespace, as the object binding gives it. */
export interface RunnerNamespace {
  readonly getByName: (
    key: string,
  ) => Pick<JobRunnerShape, "start" | "status" | "cancel" | "ack" | "result">;
}

/** Why a start is not sent where the switch is off: the jobs started go on, no other starts. */
export const NO_STARTS = "the sandbox's switch is off: no job starts";

/** Any failure of the binding or the call: the runner not reached, which the adapter retries. */
const unreached = (e: unknown) =>
  new RunnerUnavailable({
    reason:
      e instanceof Error && e.message !== "" ? e.message : "the job's runner could not be reached",
  });

/** `e`, where it is the runner's own answer `own` keeps; else the runner not reached. */
const keeping =
  <K>(own: (e: unknown) => e is K) =>
  (e: unknown): K | RunnerUnavailable =>
    own(e) ? e : unreached(e);

const isInvalid = (e: unknown): e is JobRunner.InvalidRequest =>
  e instanceof JobRunner.InvalidRequest;
const isUnreadable = (e: unknown): e is JobRunner.DeliveryUnreadable =>
  e instanceof JobRunner.DeliveryUnreadable;
const none = (_: unknown): _ is never => false;

/**
 * The requester's front over the runners' namespace, bound to the queue's tag. A start keeps the
 * runner's refusal of the request, and any other failure of a start sent is its answer unknown
 * (`StartUnanswered`): the runner may hold the job. A result keeps its delivery the runner cannot
 * read whole. Every other failure, a runner not found among them, is the runner not reached.
 */
export const frontOver = (runners: RunnerNamespace, starts = true, tag = REQUESTER_TAG) =>
  Front.make<RunnerUnavailable | StartUnanswered>(tag, (key) =>
    Effect.map(Effect.try({ try: () => runners.getByName(key), catch: unreached }), (runner) => ({
      // Sent, a start that fails but by the runner's refusal may still have been taken: unknown.
      // Where no job starts, none is sent: the runner is not asked.
      start: (input: unknown) =>
        !starts
          ? Effect.fail(new RunnerUnavailable({ reason: NO_STARTS }))
          : Effect.mapError(
              Effect.suspend(() => runner.start(input as never)),
              (e: unknown): JobRunner.InvalidRequest | StartUnanswered =>
                isInvalid(e)
                  ? e
                  : new StartUnanswered({
                      reason:
                        e instanceof Error && e.message !== ""
                          ? e.message
                          : "the start's answer never came",
                    }),
            ),
      status: Effect.mapError(
        Effect.suspend(() => runner.status()),
        keeping(none),
      ) as Effect.Effect<Front.Status | undefined, RunnerUnavailable>,
      cancel: (digest: string) =>
        Effect.mapError(
          Effect.suspend(() => runner.cancel(digest)),
          keeping(none),
        ),
      ack: (attempt: number) =>
        Effect.mapError(
          Effect.suspend(() => runner.ack(attempt)),
          keeping(none),
        ),
      result: (attempt: number) =>
        Effect.mapError(
          Effect.suspend(() => runner.result(attempt)),
          keeping(isUnreadable),
        ),
    })),
  );

/**
 * The PR's history as the adapter writes it: a job's events through the queue's door, which keeps
 * them once for their key (`Queue.jobEvents`), and a run's spend in the workspace's runs.
 */
export const historyOf = (o: {
  readonly installationId: number;
  readonly repoId: number;
  readonly events: (
    pr: number,
    events: ReadonlyArray<JobEvent>,
    key: string,
  ) => Effect.Effect<void, unknown>;
  readonly projection: Projection["Service"];
}): History => ({
  record: (pr, events, key) => o.events(pr, events, key),
  spent: (spent) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const applied = yield* o.projection.apply([
        {
          _tag: "Run",
          installationId: o.installationId,
          repoId: o.repoId,
          jobKey: spent.jobKey,
          attempt: spent.attempt,
          pr: spent.pr,
          at,
          task: spent.task as Spend.SpendTask,
          effort: Option.some(spent.effort),
          metered: spent.metered,
          shown: shownOf(spent.events),
        },
      ]);
      // Written, or there already: a refused row is not where billing reads it, so it is not spent.
      const [refused] = applied.refused;
      if (refused !== undefined) return yield* Effect.fail(new Error(refused.reason));
    }),
});

/**
 * The queue job a request names, from the object's own store: by its PR, run and job, among the
 * job rows themselves, so a job is found while its row is kept, its lane's run gone or never its
 * (a job beside the lane). A request's id names no trunk, so where two keys' jobs share them, the
 * one recorded last is its.
 */
export const jobNamed =
  (store: QueueStore["Service"]) =>
  (named: Named): Effect.Effect<Option.Option<QueueJob>, unknown> =>
    Effect.gen(function* () {
      let found: QueueJob | undefined;
      for (const row of yield* store.jobsOfPr(named.pr)) {
        const parts = partsOf(row.id);
        if (parts?.pr !== named.pr || parts.run !== named.run || parts.job !== named.job) continue;
        if (found !== undefined && found.startedAt > row.startedAt) continue;
        found = {
          id: row.id,
          spec: row.spec as SandboxJob,
          open: Option.isNone(row.result),
          startedAt: row.startedAt,
          deadline: row.deadline,
          ...(Option.isSome(row.asked) ? { asked: row.asked.value } : {}),
        };
      }
      return Option.fromNullishOr(found);
    });

/**
 * A stack's records in the object's own store, beside its queue jobs' rows: read there, and
 * written through the queue's door (`written`), each write made only over the version it read. A
 * record is the run's own JSON, written by it.
 */
export const stackRecordsOf = (
  store: QueueStore["Service"],
  written: PortDeps["stackWritten"],
): StackRecords => ({
  read: (id) =>
    Effect.map(store.stackRecord(id), (r) => Option.getOrUndefined(r) as StackRecord | undefined),
  write: (id, version, next) =>
    written(id, version, { version: next.version, settled: settled(next), record: next }),
  owing: store.unsettledStacks,
});

export interface PortDeps {
  readonly place: {
    readonly installationId: number;
    readonly repoId: number;
    readonly publicUrl: string;
  };
  readonly repo: Parameters<typeof makeAdapter>[0]["repo"];
  readonly runners: RunnerNamespace;
  readonly github: GitHub["Service"];
  readonly gitData: GitData["Service"];
  /** The repository's GraphQL node id: what the queue's job ids begin with, and a push names. */
  readonly repoNodeId: Effect.Effect<string, unknown>;
  readonly queueStore: QueueStore["Service"];
  readonly projection: Projection["Service"];
  readonly hasKey: (provider: Provider.Provider) => Effect.Effect<boolean, unknown>;
  readonly onPlan: (provider: Provider.Provider) => Effect.Effect<boolean, unknown>;
  readonly runs: RunCounts;
  /** The queue's `jobFinished`, `jobExtended` and `jobEvents`, through its door. */
  readonly events: (
    pr: number,
    events: ReadonlyArray<JobEvent>,
    key: string,
  ) => Effect.Effect<void, unknown>;
  readonly finished: (id: string, result: JobResult) => Effect.Effect<void, unknown>;
  /** The queue's `jobAsked`, through its door: what a job's runner is about to be asked. */
  readonly asked: (id: string, requesterId: string | undefined) => Effect.Effect<void, unknown>;
  /** The queue's `stackRecordWritten`, through its door: a stack run's record written. */
  readonly stackWritten: (
    id: string,
    version: number,
    next: { readonly version: number; readonly settled: boolean; readonly record: unknown },
  ) => Effect.Effect<boolean, unknown>;
  readonly extended: (id: string, until: number) => Effect.Effect<void, unknown>;
  /** The review worker's side of a review's run: its attempt awaited, and its delivery taken. */
  readonly reviews: {
    readonly awaited: ReviewStartDeps["awaited"];
    readonly isAwaited: ReviewStartDeps["isAwaited"];
    readonly awaiting: ReviewStartDeps["awaiting"];
    readonly forgotten: ReviewStartDeps["forgotten"];
    readonly holds: ReviewStartDeps["holds"];
    readonly concluded: ReviewStartDeps["concluded"];
    readonly store: ReviewStore;
    /**
     * Whether the repository is private: read for a run the provider would not run, alone. None
     * given: not known, so such a run's delivery is left unacked, its count standing.
     */
    readonly isPrivate?: Effect.Effect<boolean, unknown>;
  };
  /** One step of a queue job's at a time: the object's own, kept across its alarms. */
  readonly lock: ReturnType<typeof memoryJobLock>;
  /**
   * Whether a job may start: not where the switch is off, though a job already started is still
   * taken (its notice, its result). A start, a delivery's merge among them, is not sent.
   */
  readonly starts?: boolean;
}

/** The adapter over the runners, and the queue's `Sandbox` over it: one PR's jobs and a stack's. */
export const portOf = (deps: PortDeps) => {
  const starts = deps.starts ?? true;
  const front = frontOver(deps.runners, starts);
  // Where no job starts, none is counted either: a count that fails asks nothing.
  const runs: RunCounts = starts
    ? deps.runs
    : { ...deps.runs, counted: () => Effect.fail(new RunnerUnavailable({ reason: NO_STARTS })) };
  const history = historyOf({
    installationId: deps.place.installationId,
    repoId: deps.place.repoId,
    events: deps.events,
    projection: deps.projection,
  });
  const adapter = makeAdapter({
    place: deps.place,
    repo: deps.repo,
    repoNodeId: deps.repoNodeId,
    runner: front,
    lock: deps.lock,
    github: deps.github,
    gitData: deps.gitData,
    stacks: stackRecordsOf(deps.queueStore, deps.stackWritten),
    hasKey: deps.hasKey,
    onPlan: deps.onPlan,
    job: jobNamed(deps.queueStore),
    finished: deps.finished,
    asked: deps.asked,
    extended: deps.extended,
    starts,
    history,
    runs,
  });
  const sandbox: Sandbox["Service"] = adapter.sandbox;
  // The review's own requester over the same runners, kept by the same rules: its runs counted
  // as the queue's, none started where the switch is off. Nothing starts a review here yet.
  const reviewFront = frontOver(deps.runners, starts, ReviewRequests.REVIEW_TAG);
  const starts_ = reviewStarts({
    runner: reviewFront,
    runs,
    repoNodeId: deps.repoNodeId,
    awaited: deps.reviews.awaited,
    isAwaited: deps.reviews.isAwaited,
    awaiting: deps.reviews.awaiting,
    forgotten: deps.reviews.forgotten,
    holds: deps.reviews.holds,
    concluded: deps.reviews.concluded,
  });
  const review = {
    starts: starts_,
    /** A review's run started, as the worker reads the requester's answer (`StartAnswer`). */
    startFor: (ask: RunAsk, isPrivate: boolean) => startAnswerOf(starts_.review(ask, isPrivate)),
    /** An answer's run started, as the question's take reads the requester's answer. */
    answerFor: (ask: QuestionAsk, isPrivate: boolean) =>
      startAnswerOf(starts_.answer(ask, isPrivate)),
    consumer: reviewConsumer({
      place: deps.place,
      runner: reviewFront,
      store: deps.reviews.store,
      runs,
      history,
      repoNodeId: deps.repoNodeId,
      isPrivate:
        deps.reviews.isPrivate ??
        Effect.fail(new Error("the repository's visibility is not given")),
    }),
  };
  return { sandbox, adapter, front, review };
};

/** A start of the review's requester, as the worker reads its answer (`StartAnswer`). */
const startAnswerOf = (
  start: Effect.Effect<unknown, unknown>,
): Effect.Effect<StartAnswer, unknown> =>
  start.pipe(
    Effect.as<StartAnswer>({ kind: "started" }),
    Effect.catch((e: unknown) =>
      Effect.suspend((): Effect.Effect<StartAnswer, unknown> => {
        // A start, a record or a forget under a claim that is over: by its tag, as each says it.
        if (e instanceof ClaimOver || e instanceof AttemptClaimOver)
          return Effect.succeed({ kind: "lost", why: e.reason });
        if (e instanceof RequestRefused) return Effect.succeed({ kind: "refused", why: e.reason });
        if (e instanceof SandboxNotYet) return Effect.succeed({ kind: "not yet", why: e.reason });
        // The runner refused it for want of room: the review waits for a slot.
        if (e instanceof SandboxError && e.reason === REFUSED.AtCapacity)
          return Effect.succeed({ kind: "at capacity", why: e.reason });
        if (e instanceof SandboxError || e instanceof RunnerUnavailable)
          return Effect.succeed({ kind: "for now", why: e.reason });
        return Effect.fail(e);
      }),
    ),
  );

/**
 * The review worker's side, which does not run yet: no review is started, and a delivery of one
 * fails its take, unacked, for the runner to tell it again once the worker runs.
 */
export const noReviewWorker: PortDeps["reviews"] = {
  awaited: () => Effect.fail(new Error("the review worker does not run yet")),
  isAwaited: () => Effect.fail(new Error("the review worker does not run yet")),
  awaiting: () => Effect.fail(new Error("the review worker does not run yet")),
  forgotten: () => Effect.fail(new Error("the review worker does not run yet")),
  holds: () => Effect.fail(new Error("the review worker does not run yet")),
  concluded: () => Effect.fail(new Error("the review worker does not run yet")),
  store: {
    reviewed: () => Effect.fail(new Error("the review worker does not run yet")),
    answered: () => Effect.fail(new Error("the review worker does not run yet")),
  },
};

/**
 * The review worker's take of its deliveries, as the review's consumer hands them over, each by
 * its attempt's record (`reviewDeliveriesOf`): a review's keeps what it brought on that record
 * (its end, its spend and its events, for the conclusion and billing); an answer's concludes its
 * attempt, and its answer is taken.
 */
export const reviewDeliveriesOver = (
  deliveries: ReturnType<typeof reviewDeliveriesOf>,
): ReviewStore => ({
  reviewed: (named, ended, d) =>
    deliveries.reviewed(
      named,
      ended,
      d.request.expectedHead,
      keptOf(ended, d.request.trunk, d.metered, d.ran?.events ?? []),
    ),
  answered: (named, ended) => deliveries.answered(named, ended),
});

/**
 * A runner's notice, as its text, read through the requester's consumer over `port`: its result
 * fetched from the runner, taken into the queue by the adapter (only for a queue job still open
 * whose latest request it is), then acked to the runner. Each step is safe to do again.
 */
export const noticeOver = (port: ReturnType<typeof portOf>) =>
  dispatch([
    consumer({
      runner: port.front,
      delivered: port.adapter.delivered,
      started: port.adapter.started,
    }),
    // A review's notice reaches the review's consumer alone, by its tag.
    port.review.consumer,
  ]);
