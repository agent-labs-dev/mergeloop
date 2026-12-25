import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { Views } from "@mergeloop/api/routes";
import type { PrNumber, RepoName } from "@mergeloop/core";
import {
  type NeedRead,
  type PostRetry,
  type QueueEvent,
  QueueLanes,
  QueueLanesFailed,
  type QueueRead,
  QueueWake,
  type ReviewRead,
} from "@mergeloop/handlers";
import type { Consumed } from "@mergeloop/requester";
import type { ProbeReport } from "@mergeloop/store/probe";
import { DoorMessage, type DoorMessageEncoded } from "@mergeloop/webhooks";
import { isOn, Workspaces } from "@mergeloop/workspace";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Applied, DoorView } from "./Delivery.ts";
import type RepoQueue from "./RepoQueue.ts";
import {
  nextAlarm,
  PROBE_OBJECT,
  type RepoQueueState,
  START_OBJECT,
  type Started,
  TICK_AFTER_MS,
} from "./RepoQueue.ts";

/** What a repository's object made of a runner's notice (`Consumed`), or "off": no runners there. */
export type Noticed = Consumed | "off";

/** A repo's queue actor could not be reached or failed to answer: worth a retry. */
export class QueueUnavailable extends Data.TaggedError("QueueUnavailable")<{
  readonly key: string;
  readonly cause: unknown;
}> {}

// Alchemy (2.0.0-beta.88) types a stub method as the object's own method, so it carries the
// object's `RuntimeContext` requirement and hides the `RpcCallError` the call can fail with.
// The stub needs no `RuntimeContext` (`makeRpcStub` in @alchemy.run/cloudflare Workers/Rpc.ts);
// this states what the call really does. Retire it when the stub type stops mirroring them.
const rpc =
  (key: string) =>
  <A, E>(call: () => Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A, QueueUnavailable> =>
    // `getByName` runs inside the effect, so a stub that cannot be made fails the call too.
    Effect.try({
      try: () => call() as unknown as Effect.Effect<A, unknown>,
      catch: (cause) => cause,
    }).pipe(
      Effect.flatten,
      Effect.mapError((cause) => new QueueUnavailable({ key, cause })),
    );

/**
 * The name of a repository's object: GitHub's id of the repository, and nothing else. Made here
 * alone; every method takes the id.
 */
const nameOf = (repoId: number): string => `repo:${repoId}`;

/** Whether `n` can be GitHub's id of a repository: an integer from 1 that a number holds whole. */
const isRepoId = (n: number) => Number.isSafeInteger(n) && n > 0;

/** `call` on the object of repository `repoId`; an id that is no repository's addresses nothing. */
const onRepo =
  (repoId: number) =>
  <A, E>(
    call: (name: string) => Effect.Effect<A, E, RuntimeContext>,
  ): Effect.Effect<A, QueueUnavailable> =>
    isRepoId(repoId)
      ? rpc(nameOf(repoId))(() => call(nameOf(repoId)))
      : Effect.fail(new QueueUnavailable({ key: String(repoId), cause: "not a repository id" }));

/** What a dev stack's test does to one object; each refused on a deployment. */
export interface DevDriver {
  readonly set: (
    queue: "on" | "off",
    sandbox: "on" | "none",
  ) => Effect.Effect<void, QueueUnavailable>;
  readonly advance: (ms: number) => Effect.Effect<void, QueueUnavailable>;
  /** What ran, and which activation of the object ran it. */
  readonly alarm: Effect.Effect<
    { readonly outcome: string; readonly ran: ReadonlyArray<string>; readonly activation: string },
    QueueUnavailable
  >;
  readonly jobFinished: (id: string, result: unknown) => Effect.Effect<void, QueueUnavailable>;
  readonly evict: Effect.Effect<void, QueueUnavailable>;
}

const noDev = (repoId: number): DevDriver => {
  const no = Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "no dev driver" }));
  return { set: () => no, advance: () => no, alarm: no, jobFinished: () => no, evict: no };
};

/** Each repository's object, by GitHub's id of the repository. */
export class RepoQueues extends Context.Service<
  RepoQueues,
  {
    readonly wake: (repoId: number) => Effect.Effect<RepoQueueState, QueueUnavailable>;
    readonly status: (repoId: number) => Effect.Effect<RepoQueueState, QueueUnavailable>;
    /** Runs the store probe in an object of its own, no repository's. Dev only: it writes. */
    readonly probe: Effect.Effect<ProbeReport, QueueUnavailable>;
    /** Hands a door message to the repository's object: `Delivery.deliver` there. */
    readonly deliver: (
      repoId: number,
      message: DoorMessageEncoded,
    ) => Effect.Effect<Applied, QueueUnavailable>;
    /** What the door's messages left in the repository's object. */
    readonly door: (repoId: number) => Effect.Effect<DoorView, QueueUnavailable>;
    /**
     * Hands a runner's notice of a job's end, as its text, to the object of the repository it
     * names (`RepoQueue`'s `jobNotice`): what became of it, or "off" with no runners asked there.
     */
    readonly notice: (repoId: number, text: string) => Effect.Effect<Noticed, QueueUnavailable>;
    /** A dev stack's test drives the repository's object by hand (`RepoQueue`'s dev RPCs). */
    readonly dev: (repoId: number) => DevDriver;
    /** The repository's lanes, as the queue's route shows them (`repoLanes`). */
    readonly lanes: (
      repoId: number,
      repo: RepoName,
    ) => Effect.Effect<ReadonlyArray<Views.LaneView>, QueueUnavailable>;
    /** Its lanes and the last exits of `prs`, from one transaction (`queueRead`). */
    readonly read: (
      repoId: number,
      repo: RepoName,
      prs: ReadonlyArray<number>,
    ) => Effect.Effect<QueueRead, QueueUnavailable>;
    /** Its queue events, newest first, of `pr` or of all, at most `limit` (`queueEvents`). */
    readonly events: (
      repoId: number,
      pr: Option.Option<number>,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<QueueEvent>, QueueUnavailable>;
    /** What `next_need` reads of PR `pr` (`objectNeed`), from one transaction. */
    readonly need: (
      repoId: number,
      repo: RepoName,
      pr: number,
      limit: number,
    ) => Effect.Effect<NeedRead, QueueUnavailable>;
    /** PR `pr`'s review of `head`, or its newest without one (`objectReview`). */
    readonly review: (
      repoId: number,
      repo: RepoName,
      pr: number,
      head: Option.Option<string>,
    ) => Effect.Effect<Option.Option<ReviewRead>, QueueUnavailable>;
    /** Its author's retry of PR `pr`'s failed review of `head` (`objectRetryForAuthor`). */
    readonly retryForAuthor: (
      repoId: number,
      pr: number,
      head: string,
      trunk: string,
      max: number,
    ) => Effect.Effect<boolean, QueueUnavailable>;
    /** Its author's retry of PR `pr`'s given-up post of `head` (`objectRetryPostForAuthor`). */
    readonly retryPostForAuthor: (
      repoId: number,
      pr: number,
      head: string,
      trunk: string,
      max: number,
    ) => Effect.Effect<PostRetry, QueueUnavailable>;
    /**
     * Starts the repository's queue, the switch on, if it has no alarm yet, its first alarm
     * `delayMs` on (`RepoQueue.start`).
     */
    readonly start: (repoId: number, delayMs: number) => Effect.Effect<Started, QueueUnavailable>;
    /** Where the start run stopped (`START_OBJECT`): `""` to start from the first repo. */
    readonly startCursor: Effect.Effect<string, QueueUnavailable>;
    readonly setStartCursor: (cursor: string) => Effect.Effect<void, QueueUnavailable>;
  }
>()("@mergeloop/server/RepoQueues") {
  /** One Durable Object per repository, named by `nameOf` its id. */
  static readonly durable = (queues: Cloudflare.DurableObject<RepoQueue>) =>
    Layer.succeed(
      RepoQueues,
      RepoQueues.of({
        wake: (repoId) => onRepo(repoId)((name) => queues.getByName(name).wake(name)),
        status: (repoId) => onRepo(repoId)((name) => queues.getByName(name).status(name)),
        probe: Effect.suspend(() =>
          rpc(PROBE_OBJECT)(() => queues.getByName(PROBE_OBJECT).probe()),
        ),
        deliver: (repoId, message) =>
          onRepo(repoId)((name) => queues.getByName(name).deliver(message)),
        door: (repoId) => onRepo(repoId)((name) => queues.getByName(name).door()),
        notice: (repoId, text) => onRepo(repoId)((name) => queues.getByName(name).notice(text)),
        lanes: (repoId, repo) =>
          onRepo(repoId)((name) => queues.getByName(name).lanes(repo.toString())),
        read: (repoId, repo, prs) =>
          onRepo(repoId)((name) => queues.getByName(name).read(repoId, repo.toString(), prs)),
        events: (repoId, pr, limit) =>
          onRepo(repoId)((name) =>
            queues.getByName(name).events(repoId, Option.getOrNull(pr), limit),
          ),
        need: (repoId, repo, pr, limit) =>
          onRepo(repoId)((name) => queues.getByName(name).need(repoId, repo.toString(), pr, limit)),
        review: (repoId, repo, pr, head) =>
          Effect.map(
            onRepo(repoId)((name) =>
              queues.getByName(name).review(repoId, repo.toString(), pr, Option.getOrNull(head)),
            ),
            (r) => Option.fromNullishOr(r as ReviewRead | null),
          ),
        retryForAuthor: (repoId, pr, head, trunk, max) =>
          onRepo(repoId)((name) =>
            queues.getByName(name).retryForAuthor(repoId, pr, head, trunk, max),
          ),
        retryPostForAuthor: (repoId, pr, head, trunk, max) =>
          onRepo(repoId)((name) =>
            queues.getByName(name).retryPostForAuthor(repoId, pr, head, trunk, max),
          ),
        dev: (repoId) => {
          const on = onRepo(repoId);
          return {
            set: (queue, sandbox) => on((name) => queues.getByName(name).devSet(queue, sandbox)),
            advance: (ms) => on((name) => queues.getByName(name).devAdvance(ms)),
            alarm: on((name) => queues.getByName(name).devAlarm()),
            jobFinished: (id, result) =>
              on((name) => queues.getByName(name).devJobFinished(id, result)),
            evict: on((name) => queues.getByName(name).devEvict()),
          };
        },
        startCursor: Effect.suspend(() =>
          rpc(START_OBJECT)(() => queues.getByName(START_OBJECT).startCursor()),
        ).pipe(Effect.map((c) => (c as string | null) ?? "")),
        setStartCursor: (cursor) =>
          Effect.suspend(() =>
            rpc(START_OBJECT)(() => queues.getByName(START_OBJECT).setStartCursor(cursor)),
          ),
        start: (repoId, delayMs) =>
          onRepo(repoId)((name) => queues.getByName(name).start(repoId, delayMs)).pipe(
            Effect.map((started) => started as Started),
          ),
      }),
    );

  /** Queues held in memory, whose alarms never fire, for tests that need no Worker. */
  static readonly layerMemory = Layer.sync(RepoQueues, () => {
    const queues = new Map<number, RepoQueueState>();
    const status = (repoId: number) =>
      Effect.sync(
        () =>
          queues.get(repoId) ?? {
            key: nameOf(repoId),
            wokeAt: null,
            alarmAt: null,
            ticks: 0,
            failing: null,
          },
      );
    return RepoQueues.of({
      // No runners in memory: a notice changes nothing.
      notice: () => Effect.succeed("off" as const),
      wake: (repoId) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const before = yield* status(repoId);
          const next = {
            ...before,
            wokeAt: now,
            alarmAt: nextAlarm(before.alarmAt, now + TICK_AFTER_MS),
          };
          queues.set(repoId, next);
          return next;
        }),
      status,
      probe: Effect.fail(new QueueUnavailable({ key: PROBE_OBJECT, cause: "no SQLite in memory" })),
      deliver: (repoId) =>
        Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "no SQLite in memory" })),
      door: (repoId) =>
        Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "no SQLite in memory" })),
      // No object, so no lane, and no exit.
      lanes: () => Effect.succeed([]),
      read: () => Effect.succeed({ lanes: [], exits: [] }),
      events: () => Effect.succeed([]),
      need: () =>
        Effect.succeed({ read: { lanes: [], exits: [] }, exit: null, events: [], enqueued: null }),
      review: () => Effect.succeed(Option.none()),
      retryForAuthor: () => Effect.succeed(false),
      retryPostForAuthor: () => Effect.succeed("not queued" as const),
      dev: noDev,
      start: (repoId) =>
        Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "no SQLite in memory" })),
      startCursor: Effect.fail(
        new QueueUnavailable({ key: START_OBJECT, cause: "no SQLite in memory" }),
      ),
      setStartCursor: () =>
        Effect.fail(new QueueUnavailable({ key: START_OBJECT, cause: "no SQLite in memory" })),
    });
  });

  /** Every call fails as an unreachable actor does, for tests of the 503 path. */
  static readonly layerUnavailable = Layer.succeed(
    RepoQueues,
    RepoQueues.of({
      wake: (repoId) => Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      status: (repoId) => Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      probe: Effect.fail(new QueueUnavailable({ key: PROBE_OBJECT, cause: "down" })),
      deliver: (repoId) =>
        Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      door: (repoId) => Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      notice: (repoId) => Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      lanes: (repoId) => Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      read: (repoId) => Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      events: (repoId) => Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      need: (repoId) => Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      review: (repoId) => Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      retryForAuthor: (repoId) =>
        Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      retryPostForAuthor: (repoId) =>
        Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      dev: noDev,
      start: (repoId) => Effect.fail(new QueueUnavailable({ key: nameOf(repoId), cause: "down" })),
      startCursor: Effect.fail(new QueueUnavailable({ key: START_OBJECT, cause: "down" })),
      setStartCursor: () => Effect.fail(new QueueUnavailable({ key: START_OBJECT, cause: "down" })),
    }),
  );

  /** The queue route's lanes, each repository's from its object. */
  static readonly lanes: Layer.Layer<QueueLanes, never, RepoQueues> = Layer.effect(
    QueueLanes,
    Effect.map(RepoQueues, (queues) =>
      QueueLanes.of({
        ofRepo: (repoId, repo) =>
          Effect.mapError(
            queues.lanes(repoId, repo),
            (cause) => new QueueLanesFailed({ repoId, cause }),
          ),
        read: (repoId, repo, prs) =>
          Effect.mapError(
            queues.read(repoId, repo, prs),
            (cause) => new QueueLanesFailed({ repoId, cause }),
          ),
        events: (repoId, pr, limit) =>
          Effect.mapError(
            queues.events(repoId, pr, limit),
            (cause) => new QueueLanesFailed({ repoId, cause }),
          ),
        need: (repoId, repo, pr, limit) =>
          Effect.mapError(
            queues.need(repoId, repo, pr, limit),
            (cause) => new QueueLanesFailed({ repoId, cause }),
          ),
        review: (repoId, repo, pr, head) =>
          Effect.mapError(
            queues.review(repoId, repo, pr, head),
            (cause) => new QueueLanesFailed({ repoId, cause }),
          ),
        retryForAuthor: (repoId, pr, head, trunk, max) =>
          Effect.mapError(
            queues.retryForAuthor(repoId, pr, head, trunk, max),
            (cause) => new QueueLanesFailed({ repoId, cause }),
          ),
        retryPostForAuthor: (repoId, pr, head, trunk, max) =>
          Effect.mapError(
            queues.retryPostForAuthor(repoId, pr, head, trunk, max),
            (cause) => new QueueLanesFailed({ repoId, cause }),
          ),
      }),
    ),
  );

  /**
   * The queue of a repo whose PRs' labels a route changed (`relabeled` of the Rust): when its
   * queue runs, its object is handed a door message that marks each PR changed, and wakes, as a
   * webhook's delivery does. A repo whose queue does not run is sent nothing: no object is made
   * for it, and its PRs wait for their webhooks, which mark them as well. A wake naming no PR
   * sends nothing. Best effort, as the Rust's: a failure is logged and never fails the request,
   * whose labels changed already.
   */
  static readonly wake: Layer.Layer<QueueWake, never, RepoQueues | Workspaces> = Layer.effect(
    QueueWake,
    Effect.gen(function* () {
      const queues = yield* RepoQueues;
      const workspaces = yield* Workspaces;
      const encode = Schema.encodeEffect(DoorMessage);
      return QueueWake.of({
        relabeled: (installationId, { repoId, name }, prs) =>
          Effect.gen(function* () {
            // A wake that names no PR would only wake the queue to read nothing new.
            if (prs.length === 0) return;
            const state = yield* workspaces.repoState(installationId, repoId);
            if (!Option.exists(state, isOn)) return;
            const message = yield* encode({
              delivery: "",
              repoId,
              repo: name,
              installationId,
              changes: prs.map((number) => ({ kind: "pr" as const, number: number as PrNumber })),
              pushed: Option.none(),
              labeled: Option.none(),
              forkLabeled: Option.none(),
              unlabeled: Option.none(),
              labelChanged: [],
              replied: Option.none(),
            });
            yield* queues.deliver(repoId, message);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("relabeled PRs wait for their webhooks: the wake failed", cause),
            ),
            Effect.annotateLogs({ installation: installationId, repo: name.toString(), prs }),
          ),
      });
    }),
  );
}
