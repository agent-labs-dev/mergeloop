import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import { type PrNumber, RepoName } from "@mergeloop/core";
import { RequestCount } from "@mergeloop/github";
import {
  appKeyOf,
  InstanceDefaults,
  type NeedRead,
  type QueueRead,
  queueEvents,
  queueOf,
  queueRead,
  repliesHeld,
  repoLanes,
  reviewRead,
} from "@mergeloop/handlers";
import {
  Billing,
  type JobResult,
  META,
  Queue,
  type QueueEnv,
  type Sandbox,
} from "@mergeloop/queue";
import { limitIn, memoryJobLock, type RunCounts } from "@mergeloop/requester";
import {
  LEASE_MS,
  POST_RETRY_MS,
  retryForAuthor,
  retryPostForAuthor,
  reviewAttemptsOf,
  reviewDeliveriesOf,
} from "@mergeloop/review";
import * as Store from "@mergeloop/store";
import { type ProbeReport, probe } from "@mergeloop/store/probe";
import { Vault, Scope as VaultScope } from "@mergeloop/vault";
import { isOn, Projection, Workspaces } from "@mergeloop/workspace";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { Database } from "./Database.ts";
import { deliver, REPO_ID, view } from "./Delivery.ts";
import { devRoutesAtRuntime } from "./DevRoutes.ts";
import { forwardedGitHub, forwardedSandbox, seamsFor } from "./DevSeams.ts";
import { decode } from "./DevWire.ts";
import {
  ALARM_FLOOR_MS,
  alarmAfter,
  alarmForFact,
  detail,
  FAILING_AFTER,
  FAILURES,
  type Failing,
  type Failure,
  factWithAlarm,
  handOver,
  keepEarlier,
  lanesSaying,
  livePending,
  queueSwitchAtRuntime,
  type Ran,
  ranAlarm,
  setsAlarm,
} from "./Hosted.ts";
import { liveReviewWake, REVIEW_REQUESTS_PER_ALARM } from "./LiveReviewWake.ts";
import { failureTagOf } from "./Notices.ts";
import { publicUrlAtRuntime } from "./PublicUrl.ts";
import {
  type AppNow,
  appClients,
  billing,
  billingSetup,
  doorEnv,
  nodeIdKept,
  onPlanOf,
  queueEnv,
  readApp,
  runCountsOf,
  webhooksOn,
} from "./QueueEnv.ts";
import {
  alarmChecks,
  buildStore,
  DEV_QUEUE,
  DEV_SANDBOX,
  DEV_SKEW,
  mayProbe,
  nextAlarm,
  QUEUE_KEY,
  TICK_AFTER_MS,
  TICKS,
  WOKE_AT,
} from "./QueueStore.ts";
import {
  decodeReviewFailing,
  failingRow,
  finiteOrZero,
  limitCeiling,
  REVIEW_FAILING,
  ReviewWake,
  reviewAlarmAfter,
  runReviewWake,
} from "./ReviewAlarm.ts";
import { inAnyLane, privacyOf } from "./ReviewInputs.ts";
import {
  reviewSwitchAtRuntime,
  runnersFor,
  runnersUnlessDev,
  sandboxSwitchAtRuntime,
} from "./Runners.ts";
import { noticeOver, portOf, type RunnerNamespace, reviewDeliveriesOver } from "./SandboxPort.ts";
import { secretKeyAtRuntime } from "./Secrets.ts";
import { storesOn } from "./Services.ts";
import {
  decodeSweepFailing,
  decodeSweepNext,
  failingAfter,
  heldUntil,
  notDueBefore,
  retryWait,
  runStackSweep,
  SWEEP_FAILING,
  SWEEP_NEXT,
  type SweepFailing,
} from "./StackSweep.ts";

export { nextAlarm, TICK_AFTER_MS } from "./QueueStore.ts";

export interface RepoQueueState {
  readonly key: string;
  readonly wokeAt: number | null;
  readonly alarmAt: number | null;
  readonly ticks: number;
  /** Its alarms keep failing: since when, how many in a row, the last reason. */
  readonly failing: Failing | null;
}

/** What a start found: the switch off, another repo's object, an alarm set already, or none. */
export type Started = "off" | "refused" | "armed" | "started";

/** The name of the object the store probe runs in: no repo's, as a `RepoKey` holds slashes. */
export const PROBE_OBJECT = "mergeloop-store-probe";

/** The repo's failures in a row, as the alarm keeps them in `meta`. */
export const FAILING = "queue.failing";

/** At most the HTTP requests to GitHub one alarm sends, each a subrequest the platform counts. */
export const GITHUB_REQUESTS_PER_ALARM = 900;

/** The object the start run keeps its place in: no repo's, as a `RepoKey` holds slashes. */
export const START_OBJECT = "mergeloop-start-run";

/** Where the start run stopped, in its own object's `meta`. */
const START_CURSOR = "start.cursor";

/** The repo the door's queue is built for: it runs no step, so acts on no repo by its name. */
const UNNAMED = Option.getOrThrow(RepoName.parse("mergeloop/door"));

const decodeFailing = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      since: Schema.Number,
      count: Schema.Number,
      failure: Schema.Literals(Object.keys(FAILURES) as Array<Failure>),
    }),
  ),
);

/** Refused unless `repoId` is the object's own, as a delivery naming another is. */
const ownRepo = (repoId: number) =>
  Effect.gen(function* () {
    const held = yield* (yield* Store.RepoStore).meta(REPO_ID);
    if (Option.isSome(held) && held.value !== String(repoId)) {
      return yield* new Store.StoreError({
        message: `the object holds repository ${held.value}, not ${repoId}`,
      });
    }
  });

/**
 * What a PR's status reads of this object: its lanes as the queue's route shows them, and the
 * last exits of `prs` (`queueRead`), inside the caller's transaction. Refused for a repository id
 * that is not the object's own, as a delivery naming another is: only a misaddressed call sends
 * one. An object that never ran has neither lanes nor exits.
 */
export const objectRead = (repoId: number, repo: string, prs: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const store = yield* Store.RepoStore;
    yield* ownRepo(repoId);
    const name = RepoName.parse(repo);
    if (Option.isNone(name)) return { lanes: [], exits: [] } satisfies QueueRead;
    const read = yield* queueRead(name.value, prs);
    const failing = Option.flatMap(yield* store.meta(FAILING), decodeFailing);
    return { ...read, lanes: lanesSaying(repo, read.lanes, failing) } satisfies QueueRead;
  });

/**
 * The object's queue events, newest first, of `pr` or of all, at most `limit` (`queueEvents`),
 * inside the caller's transaction. Refused for a repository id that is not the object's own.
 */
export const objectEvents = (repoId: number, pr: Option.Option<number>, limit: number) =>
  Effect.andThen(ownRepo(repoId), queueEvents(pr, limit));

/**
 * PR `pr`'s review of `head`, or its newest of any head with none, as the caller named the repo
 * (`reviewRead`): `null` before its first. Refused for a repository id not the object's own.
 */
/**
 * What `next_need` reads of PR `pr` (`NeedRead`), inside the caller's transaction: the status's
 * read (`objectRead`), its last exit, the newest `limit` events of the PR or of the stack layer
 * that holds it, and when it last joined the queue. Refused for a repository id not the object's
 * own.
 */
export const objectNeed = (repoId: number, repo: string, pr: number, limit: number) =>
  Effect.gen(function* () {
    const read = yield* objectRead(repoId, repo, [pr]);
    const store = yield* Store.RepoStore;
    const exit = (yield* store.lastExits([pr as PrNumber])).find((e) => e.pr === pr);
    // A stack's hold is on a layer, whose review logs its events on that layer alone.
    const eventsOf = queueOf(read.lanes, pr)?.hold?.layer ?? pr;
    const events = yield* store.events(Option.some(eventsOf as PrNumber), limit);
    const enqueued = yield* store.lastEnqueued(pr as PrNumber);
    return {
      read,
      exit:
        exit === undefined
          ? null
          : {
              id: exit.id,
              outcome: exit.outcome,
              detail: exit.detail,
              head: Option.getOrNull(exit.head),
              at: exit.at,
            },
      events: events.map((e) => ({ at: e.at, kind: e.kind, message: e.message })),
      enqueued: Option.getOrNull(enqueued),
    } satisfies NeedRead;
  });

export const objectReview = (repoId: number, repo: string, pr: number, head: string | null) =>
  Effect.gen(function* () {
    yield* ownRepo(repoId);
    const name = RepoName.parse(repo);
    if (Option.isNone(name)) return null;
    const reviews = yield* Store.ReviewStore;
    const found =
      head === null
        ? yield* reviews.latestReview(pr as PrNumber)
        : yield* reviews.reviewAtHead(pr as PrNumber, head);
    if (Option.isNone(found)) return null;
    const read = reviewRead(found.value, name.value);
    // People's replies to it kept and not yet read: the pace read only where one is kept.
    const heard = yield* Store.Heard;
    const kept = (yield* heard.stillReplied([pr as PrNumber])).length > 0;
    const pace = kept ? yield* heard.pace : undefined;
    const held = repliesHeld(pace, pr as PrNumber, yield* Clock.currentTimeMillis);
    return held === undefined ? read : { ...read, view: { ...read.view, replies_held: held } };
  });

/**
 * Runs PR `pr`'s review of exactly `head` for `trunk` again for its author, unless it ran `max`
 * times (`retryAuthorReview`): whether it will. Refused for a repository id not the object's own.
 */
export const objectRetryForAuthor = (
  repoId: number,
  pr: number,
  head: string,
  trunk: string,
  max: number,
) => Effect.andThen(ownRepo(repoId), retryForAuthor(pr as PrNumber, head, trunk, max));

/**
 * Owes PR `pr`'s given-up post of its review of exactly `head` for `trunk` again for its author
 * (`retryPostForAuthor`), only while the PR is in a lane, which spends no retry where it is not:
 * done, limit, changed, or not queued. Refused for a repository id not the object's own.
 */
export const objectRetryPostForAuthor = (
  repoId: number,
  pr: number,
  head: string,
  trunk: string,
  max: number,
) =>
  Effect.gen(function* () {
    yield* ownRepo(repoId);
    if (!(yield* inAnyLane(yield* Store.RepoStore, pr as PrNumber))) return "not queued" as const;
    return (yield* retryPostForAuthor(pr as PrNumber, head, trunk, max)).kind;
  });

/**
 * One repo's queue actor: the single writer of that repo's queue, kept in the object's own SQLite
 * through `@mergeloop/store`, addressed by GitHub's id of the repository (`RepoQueues`). It applies
 * the webhooks' door messages (`deliver`, `Delivery.ts`), handing their facts to the repo's queue
 * (`@mergeloop/queue`, `Hosted.ts`) and setting its alarm, in one transaction; its alarm runs the
 * queue where the deployment's switch lets it (`MERGELOOP_QUEUE`).
 *
 * The object knows its repository by GitHub's id alone (`REPO_ID`, from the first delivery or
 * start). Each alarm builds the queue afresh: the installation and name from the workspace's live
 * row of that id (`Workspaces.liveRepo`), which follows renames and transfers; the App from the
 * vault, read then. One it cannot read, no step runs: the alarm says why, and backs off.
 */
export default class RepoQueue extends Cloudflare.DurableObject<RepoQueue>()(
  "RepoQueue",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const d1 = yield* Cloudflare.D1.QueryDatabase(Database);
    const sql = yield* SQL.D1(d1);
    // The Sandbox's runners, outside dev: what the queue's jobs are asked of, where the switch lets
    // it (`Runners.ts`). Bound here, the Api's Worker carries the binding; nothing else reaches it.
    const runners = yield* runnersUnlessDev;
    // Runs on activation, inside the object's `blockConcurrencyWhile`: no call is served before
    // the database is migrated. A migration that fails fails every call.
    return Effect.gen(function* () {
      const number = (o: Option.Option<string>) => Option.map(o, Number);
      const queueStore = yield* buildStore(state);
      const { store, context } = queueStore;
      /**
       * Whether an alarm was set since the running one began: a wake-up the queue's facts or a
       * delivery called for while it ran, which its own last set keeps. Known by the set itself,
       * never by comparing times.
       */
      let setWhileRunning = false;
      /**
       * Whether the running alarm's own commit left an alarm standing, set or kept: one it kept
       * stands though the clock passes it before the handler ends.
       */
      let armed = false;
      /** Whether the alarm's handler runs. */
      let running = false;
      const alarms = {
        ...queueStore.alarms,
        set: (at: number) =>
          Effect.tap(queueStore.alarms.set(at), () =>
            Effect.sync(() => {
              setWhileRunning = true;
            }),
          ),
        /**
         * The pending alarm as the platform reports it, and the one of it that stands
         * (`livePending`), for whoever reads it, the handler running or not: one set while it
         * ran, or one its own commit left, stands however soon.
         */
        pending: (now: number) =>
          Effect.map(queueStore.alarms.get, (at) => ({
            at,
            live: livePending(at, running, setWhileRunning || armed, now),
          })),
      };
      const on = yield* queueSwitchAtRuntime;
      const sandboxOn = yield* sandboxSwitchAtRuntime;
      const reviewOn = yield* reviewSwitchAtRuntime;
      // This activation's platform context, where it has one: what a job's fact handed over is run
      // in, whichever call hands it over.
      const runtime = yield* Effect.serviceOption(RuntimeContext);
      const inActivation = <A, E>(e: Effect.Effect<A, E, RuntimeContext>) =>
        Option.match(runtime, {
          onNone: () => Effect.die(new Error("no platform context to hand a job's fact over in")),
          onSome: (r) => Effect.provideService(e, RuntimeContext, r),
        });
      const publicUrl = yield* publicUrlAtRuntime;
      const dev = yield* devRoutesAtRuntime;
      // A dev stack's test may run the queue against its fakes, with the clock it advances; a
      // deployment never reads either (`DevSeams.ts`).
      const seams = yield* seamsFor(dev);
      // The runners a review runs on: where the review's switch and the sandbox's are on and the
      // stack binds them, never beside a dev stack's fakes. One value, for the activation's alarms:
      // it lets the gate start reviews and gives the alarm the wake that runs them.
      const reviewRunners = reviewOn
        ? runnersFor(sandboxOn, runners, Option.isSome(seams))
        : Option.none();
      let skew = Option.isSome(seams)
        ? Option.getOrElse(number(yield* store.meta(DEV_SKEW)), () => 0)
        : 0;
      const real = yield* Clock.Clock;
      const now = () => real.currentTimeMillisUnsafe() + skew;
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: now,
        currentTimeMillis: Effect.sync(now),
        currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: real.monotonicTimeNanos,
        sleep: (duration) => real.sleep(duration),
      };
      /** On a dev stack's test's clock, where it has one; elsewhere, as it is. */
      const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Option.isSome(seams) ? Effect.provideService(effect, Clock.Clock, clock) : effect;
      /** This activation, told apart from the next: a dev test sees an eviction by it. */
      const activation = crypto.randomUUID();
      /** The switch, which a dev stack's test may turn off for this object alone. */
      const switchOn = Effect.map(
        store.meta(DEV_QUEUE),
        (o) => on && !(Option.isSome(seams) && Option.contains(o, "off")),
      );
      /**
       * Where the deployment runs reviews (`reviewRunners`) and the queue runs, the alarm brought
       * to the review work now due (`workDueAt`: a review, an end due, a post owed, a reply the
       * replies' pace lets be read): only ever
       * earlier than one pending, never before GitHub's limit kept for the queue, and through the
       * setter that marks it set while an alarm runs, so one that runs keeps it. In the caller's
       * transaction, with the write that made the work due.
       */
      const armForReviews = Effect.gen(function* () {
        if (Option.isNone(reviewRunners) || !(yield* switchOn)) return;
        const now = yield* Clock.currentTimeMillis;
        const due = yield* Context.get(context, Store.ReviewStore).workDueAt(
          LEASE_MS,
          POST_RETRY_MS,
          now,
        );
        if (Option.isNone(due)) return;
        const limit = finiteOrZero(yield* store.meta(META.rateLimitUntil));
        const at = Math.max(due.value, limit, now + ALARM_FLOOR_MS);
        const { live } = yield* alarms.pending(now);
        if (live === null || at < live) yield* alarms.set(at);
      });
      // What the queue's world reads besides the object: the workspace's stores on D1, the vault,
      // the deployment's repo defaults, and `fetch` for GitHub.
      const world = Layer.mergeAll(
        Vault.layerFromKeys(yield* secretKeyAtRuntime),
        InstanceDefaults.layerConfig,
        FetchHttpClient.layer,
      ).pipe(Layer.provideMerge(storesOn(sql)));
      // One alarm at a time, whichever runs it.
      const alarmLock = yield* Semaphore.make(1);

      /** A queue over the object's store in `env`, for `use` alone: nothing of it is kept. */
      const withQueue = <A, E, R>(
        repo: RepoName,
        env: Layer.Layer<Exclude<QueueEnv, Store.RepoStore | Store.QueueStore>, unknown>,
        use: (queue: Queue["Service"]) => Effect.Effect<A, E, R>,
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const built = yield* Layer.build(
              Queue.layer(repo).pipe(
                Layer.provide(env),
                Layer.provide(Layer.succeedContext(context)),
              ),
            ).pipe(Effect.orDie);
            return yield* use(Context.get(built, Queue));
          }),
        ).pipe(timed);
      const withDoorQueue = <A, E, R>(use: (queue: Queue["Service"]) => Effect.Effect<A, E, R>) =>
        withQueue(UNNAMED, doorEnv, use);

      /**
       * The queue's tick asked at once: a review's post given up or owed again changes what holds
       * its PR, which the tick shows. Its wakeup alone: the alarm is the caller's to bring.
       */
      const tickForReviews = withDoorQueue((queue) => queue.wake);
      /**
       * A job's fact handed to the queue through its door, and the alarm it calls for set, in one
       * transaction (`factWithAlarm`).
       */
      const jobFact = <E>(fact: (queue: Queue["Service"]) => Effect.Effect<void, E>) =>
        withDoorQueue((queue) =>
          factWithAlarm(store.transaction, alarms, {
            fact: fact(queue),
            on: switchOn,
            next: queue.nextAlarm,
          }),
        );

      /** One step of a queue job's at a time, across this activation's alarms and deliveries. */
      const jobLock = memoryJobLock();

      /** The repository's node id, by its id, once read in this activation. */
      const nodeIds = new Map<number, string>();

      /** The runners' port for `held`, over the App's clients and the repo's runs (`SandboxPort.ts`). */
      const portFor =
        (
          held: {
            readonly repo: RepoName;
            readonly repoId: number;
            readonly installationId: number;
          },
          clients: Effect.Success<ReturnType<typeof appClients>>,
          runners: RunnerNamespace,
          vault: Context.Service.Shape<typeof Vault>,
          projection: Context.Service.Shape<typeof Projection>,
          workspaces: Context.Service.Shape<typeof Workspaces>,
          starts = true,
        ) =>
        (runs: RunCounts) =>
          portOf({
            place: { installationId: held.installationId, repoId: held.repoId, publicUrl },
            repo: held.repo,
            runners,
            github: clients.github,
            gitData: clients.gitData,
            // Read at its first need, and once in the activation it succeeds: it never changes.
            repoNodeId: nodeIdKept(nodeIds, held.repoId, clients.nodeIdOf(held.repoId)),
            queueStore: Context.get(context, Store.QueueStore),
            projection,
            hasKey: (provider) =>
              vault.hasModelKey(VaultScope.installation(held.installationId), provider),
            onPlan: onPlanOf(vault, held.installationId),
            runs,
            finished: (id, result) =>
              inActivation(jobFact((queue) => queue.jobFinished(id, result))),
            extended: (id, until) => inActivation(jobFact((queue) => queue.jobExtended(id, until))),
            asked: (id, requesterId) =>
              inActivation(withDoorQueue((queue) => queue.jobAsked(id, requesterId))),
            // A review's runs recorded in the object's own store, and its deliveries taken there.
            reviews: {
              ...reviewAttemptsOf(Context.get(context, Store.ReviewStore)),
              // A delivery made due, or put back to try again, arms the alarm in its own transaction,
              // before the runner's ack.
              store: reviewDeliveriesOver(
                reviewDeliveriesOf(Context.get(context, Store.ReviewStore), store.record, {
                  also: inActivation(armForReviews),
                  inOne: (self) => inActivation(store.transaction(self)),
                }),
              ),
              isPrivate: privacyOf(workspaces, held),
            },
            stackWritten: (id, version, next) =>
              inActivation(withDoorQueue((queue) => queue.stackRecordWritten(id, version, next))),
            events: (pr, events, key) =>
              inActivation(withDoorQueue((queue) => queue.jobEvents(pr as PrNumber, events, key))),
            lock: jobLock,
            starts,
          });

      /**
       * The App's client as last built, kept while App, key and installation stay, for its tokens.
       * Keyed by a digest of the App and its private key (`appKeyOf`): a rotated key is a new client.
       */
      let client:
        | {
            readonly key: string;
            readonly clients: Effect.Success<ReturnType<typeof appClients>>;
            readonly scope: Scope.Closeable;
          }
        | undefined;
      const gitHubFor = (app: AppNow, installationId: number) =>
        Effect.gen(function* () {
          const key = `${installationId}:${yield* appKeyOf(app.creds.id, app.creds.pem)}`;
          if (client?.key === key) return client.clients;
          const scope = Scope.makeUnsafe();
          const clients = yield* Scope.provide(appClients(app, installationId), scope).pipe(
            Effect.tapError(() => Scope.close(scope, Exit.void)),
          );
          if (client !== undefined) yield* Scope.close(client.scope, Exit.void);
          client = { key, clients, scope };
          return clients;
        });

      /**
       * The review's wake (`liveReviewWake`), where reviews run: over the App's clients as the alarm
       * keeps them and the runners' port over the repo's billing, the workspace's world beside it.
       */
      const liveWake = Option.map(
        reviewRunners,
        (asked) => (repoId: number) =>
          liveReviewWake<Layer.Success<typeof world> | Scope.Scope>({
            publicUrl,
            clientsFor: (installationId) =>
              Effect.flatMap(readApp, (app) => gitHubFor(app, installationId)),
            startsFor: (held, clients) =>
              Effect.gen(function* () {
                const setup = yield* billingSetup;
                const billed = yield* Layer.build(
                  yield* billing(held, { billing: setup, publicUrl }),
                );
                const runs = runCountsOf(Context.get(billed, Billing));
                const { review } = portFor(
                  held,
                  clients,
                  asked,
                  yield* Vault,
                  yield* Projection,
                  yield* Workspaces,
                )(runs);
                return { start: review.startFor, answer: review.answerFor };
              }),
            store: Context.get(context, Store.ReviewStore),
            repoStore: Context.get(context, Store.RepoStore),
            heard: Context.get(context, Store.Heard),
            requests: REVIEW_REQUESTS_PER_ALARM,
          })(repoId).pipe(Effect.scoped, Effect.provide(world)),
      );

      /** What one alarm runs: the switch, the repository, its queue's due steps. */
      const runAlarm = Effect.gen(function* () {
        yield* store.transaction(
          Effect.gen(function* () {
            if (Option.isNone(yield* store.meta(QUEUE_KEY))) return;
            const ticks = Option.getOrElse(number(yield* store.meta(TICKS)), () => 0);
            // Counted for the dev routes only, at least once.
            yield* store.setMeta(TICKS, String(ticks + 1));
          }),
        );
        if (!(yield* switchOn)) return { kind: "idle", why: "the switch is off" } as const;
        const repoId = number(yield* store.meta(REPO_ID));
        if (Option.isNone(repoId)) return { kind: "idle", why: "it holds no repository" } as const;
        const record = yield* (yield* Workspaces).liveRepo(repoId.value);
        if (Option.isNone(record)) {
          return { kind: "idle", why: "no workspace has its repository" } as const;
        }
        if (!isOn(record.value)) return { kind: "idle", why: "its queue is off" } as const;
        const held = {
          repo: record.value.repo,
          repoId: repoId.value,
          installationId: record.value.installationId,
        };
        const app = yield* Effect.result(readApp);
        if (Result.isFailure(app)) {
          return {
            kind: "failed",
            failure: app.failure.failure,
            detail: app.failure.reason,
          } as const;
        }
        const github = yield* Effect.result(gitHubFor(app.success, held.installationId));
        if (Result.isFailure(github)) {
          return {
            kind: "failed",
            failure: github.failure.failure,
            detail: github.failure.reason,
          } as const;
        }
        // A dev stack's test answers GitHub's calls and the sandbox's from its fakes, once the
        // App has read and its key imported as a deployment's would.
        const fakes = Option.isSome(seams)
          ? {
              github: yield* forwardedGitHub(seams.value, held.installationId, held.repoId),
              sandbox: Option.contains(yield* store.meta(DEV_SANDBOX), "none")
                ? undefined
                : yield* forwardedSandbox(seams.value, held.repoId),
            }
          : undefined;
        // The runners' sandbox, where the stack binds them: never beside a dev stack's fakes. With
        // the switch off it starts no job, but stops, settles and ends the ones already started,
        // as their notices are taken. The App's clients are this alarm's.
        const asked = runnersFor(true, runners, fakes !== undefined);
        let port: ((runs: RunCounts) => Sandbox["Service"]) | undefined;
        if (Option.isSome(asked)) {
          const of = portFor(
            held,
            github.success,
            asked.value,
            yield* Vault,
            yield* Projection,
            yield* Workspaces,
            sandboxOn,
          );
          port = (runs) => of(runs).sandbox;
        }
        const given = {
          github: fakes?.github ?? github.success.github,
          webhooks: webhooksOn(app.success.webhookSecret, publicUrl, dev),
          billing: yield* billingSetup,
          publicUrl,
          ...(fakes?.sandbox === undefined ? {} : { sandbox: fakes.sandbox }),
          ...(port === undefined ? {} : { port }),
          ...(Option.isSome(reviewRunners) ? { reviews: true } : {}),
        };
        // The review gate reads and writes the object's own reviews, beside the queue's rows.
        const env = queueEnv(held, given).pipe(
          Layer.provide(world),
          Layer.provide(Layer.succeedContext(context)),
        );
        return yield* withQueue(held.repo, env, (q) =>
          ranAlarm(q).pipe(
            Effect.provideService(RequestCount, { count: 0, limit: GITHUB_REQUESTS_PER_ALARM }),
          ),
        );
      }).pipe(Effect.provide(world));

      /**
       * A runner's notice that a job of this repository's ended (`JobResults`), read through the
       * requester's consumer over the runners' port, as the alarm's port is built: the result taken
       * into the queue, then acked to the runner. Taken while the runners are bound, the switch on
       * or off: the switch stops new starts only, so its port starts no job with it off. "off"
       * where the stack binds no runners (dev); "dropped" where the object holds no repository of
       * a workspace's, or the notice is not of a job it asked. A failure is logged by its tag and
       * is the caller's to retry: nothing was taken.
       */
      const jobNotice = (text: string) =>
        Effect.gen(function* () {
          // The switch stops new starts only: while the runners are bound, a job the queue started
          // is still taken, its result and spend kept, and no other job starts.
          const asked = runnersFor(true, runners, Option.isSome(seams));
          if (Option.isNone(asked)) return "off" as const;
          const port = yield* portNow(asked.value);
          if (Option.isNone(port)) return "dropped" as const;
          return yield* noticeOver(port.value)(text).pipe(
            // GitHub's rate limit its delivery met, unacked: kept as the review's and the sweep's,
            // in one transaction as theirs are, so of two notices at once the later limit stands.
            Effect.tapCause((cause) => {
              const until = limitIn(cause);
              if (until === undefined) return Effect.void;
              return Effect.flatMap(Clock.currentTimeMillis, (now) =>
                store.transaction(keepLimit(until, now)),
              );
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(world));

      /**
       * The runners' port over `asked` for the repository the object holds, over its billing, the
       * switch starting no job where it is off: none where it holds none of a workspace's.
       */
      const portNow = (asked: RunnerNamespace) =>
        Effect.gen(function* () {
          const repoId = number(yield* store.meta(REPO_ID));
          if (Option.isNone(repoId)) return Option.none();
          const record = yield* (yield* Workspaces).liveRepo(repoId.value);
          if (Option.isNone(record)) return Option.none();
          const held = {
            repo: record.value.repo,
            repoId: repoId.value,
            installationId: record.value.installationId,
          };
          const app = yield* readApp;
          const clients = yield* gitHubFor(app, held.installationId);
          const billed = yield* Layer.build(
            yield* billing(held, { billing: yield* billingSetup, publicUrl }),
          );
          const of = portFor(
            held,
            clients,
            asked,
            yield* Vault,
            yield* Projection,
            yield* Workspaces,
            sandboxOn,
          );
          return Option.some(of(runCountsOf(Context.get(billed, Billing))));
        });

      /** `rate_limit_until`, read as a time: 0 for none, or for anything that is not one. */
      const limitKept = Effect.map(store.meta(META.rateLimitUntil), finiteOrZero);

      /**
       * GitHub's rate limit a step met, lifting at `until`, kept for the queue's steps and the
       * review's and the sweep's to wait out: only ever later than one kept, and never past its
       * ceiling from `now`. The review's and the sweep's one rule.
       */
      const keepLimit = (until: number, now: number) =>
        Effect.gen(function* () {
          const kept = limitCeiling(until, now);
          if (kept > (yield* limitKept)) yield* store.setMeta(META.rateLimitUntil, String(kept));
        });

      /** The repo's id, for a log line: none where it cannot be read, however that fails. */
      const repoIdLogged = Effect.catchCause(
        Effect.map(store.meta(REPO_ID), (id) => Option.getOrNull(number(id))),
        () => Effect.succeed(null),
      );

      /**
       * The review's wake after the queue's alarm `ran` and committed, where one is given: its
       * own commit may only bring the alarm earlier than one that stands (`alarms.pending`),
       * writes its failure count where it changed, and keeps a limit it met for the queue. Nothing
       * in it fails the alarm: the queue's commit stands.
       */
      const reviewStep = (ran: Ran) =>
        Effect.gen(function* () {
          const woke = yield* runReviewWake(ran, {
            repoId: Effect.map(store.meta(REPO_ID), (id) => number(id)),
            limitUntil: limitKept,
          });
          if (woke.kind === "off") return;
          const now = yield* Clock.currentTimeMillis;
          const kept = yield* Effect.exit(
            store.transaction(
              Effect.gen(function* () {
                const was = Option.flatMap(yield* store.meta(REVIEW_FAILING), decodeReviewFailing);
                const review = reviewAlarmAfter(now, woke, was);
                if (failingRow(review.failing) !== failingRow(was))
                  yield* store.setMeta(REVIEW_FAILING, failingRow(review.failing));
                if (woke.kind === "woke" && Option.isSome(woke.limitedUntil))
                  yield* keepLimit(woke.limitedUntil.value, now);
                // Only ever earlier: an alarm the queue's commit left, or one set since, stands.
                // A post given up: the queue's tick at once, after GitHub's limit kept for it.
                const tick = woke.kind === "woke" && woke.tick === true;
                if (tick) yield* tickForReviews;
                const soon = tick ? Math.max(now + ALARM_FLOOR_MS, yield* limitKept) : null;
                const wanted =
                  soon === null || (review.at !== null && review.at < soon) ? review.at : soon;
                const pending = yield* alarms.pending(now);
                const at = keepEarlier(wanted, pending.live);
                if (at !== null && at !== pending.at) yield* alarms.set(at);
                return review.failing;
              }),
            ),
          );
          if (Exit.isFailure(kept)) {
            yield* Effect.logWarning("a repo's review wake could not keep its alarm").pipe(
              Effect.annotateLogs({ repoId: yield* repoIdLogged, detail: detail(kept.cause) }),
            );
            return;
          }
          if (woke.kind === "failed" && Option.isSome(kept.value)) {
            const f = kept.value.value;
            yield* (f.count >= FAILING_AFTER ? Effect.logError : Effect.logWarning)(
              f.count >= FAILING_AFTER
                ? "a repo's review wake keeps failing"
                : "a repo's review wake failed",
            ).pipe(Effect.annotateLogs({ repoId: yield* repoIdLogged, ...f, detail: woke.detail }));
          }
        }).pipe(
          // Past the queue's commit, nothing rejects the alarm: the platform would run it again.
          // Its own line too: a logger, or the cause's text, that throws ends here.
          Effect.catchCause((cause) =>
            Effect.ignoreCause(
              Effect.suspend(() =>
                Effect.logWarning("a repo's review wake could not be kept").pipe(
                  Effect.annotateLogs({ detail: detail(cause) }),
                ),
              ),
            ),
          ),
        );

      /**
       * The sweep of the stack runs that owe something (`runStackSweep`), after the queue's
       * commit and the review's wake: with none owed, one indexed read and no more. Held while
       * GitHub's limit the queue keeps is ahead, asking nothing. One that fails is tried again
       * from a minute on, doubling with each in a row to half an hour, an error from the third
       * (`SWEEP_FAILING`). Its next time may only bring the alarm earlier. Nothing in it
       * fails the alarm or changes what the queue ran. With the runners unbound (dev), none is
       * swept.
       */
      const sweepStep = (ran: Ran) =>
        Effect.gen(function* () {
          if (ran.kind !== "ran") return;
          const asked = runnersFor(true, runners, Option.isSome(seams));
          if (Option.isNone(asked)) return;
          const owing = yield* Effect.exit(Context.get(context, Store.QueueStore).unsettledStacks);
          if (Exit.isSuccess(owing) && owing.value.length === 0) return;
          // Not due before the time its last pass left, for the same runs: the alarm is brought
          // to it, after GitHub's limit kept, and nothing more is read or asked.
          if (Exit.isSuccess(owing)) {
            const kept = yield* Effect.catchCause(
              Effect.map(store.meta(SWEEP_NEXT), (row) => Option.flatMap(row, decodeSweepNext)),
              () => Effect.succeed(Option.none()),
            );
            const now = yield* Clock.currentTimeMillis;
            const due = notDueBefore(kept, owing.value, now);
            if (due !== undefined) {
              // The limit unreadable: swept in full, which arms as on any failure.
              const until = yield* Effect.exit(limitKept);
              if (Exit.isSuccess(until)) {
                // No row written: the alarm alone, with no transaction around it.
                const pending = yield* alarms.pending(now);
                const at = keepEarlier(heldUntil(Math.max(due, until.value), now), pending.live);
                if (at !== null && at !== pending.at) yield* alarms.set(at);
                return;
              }
            }
          }
          const repoId = yield* repoIdLogged;
          // Its failures in a row so far: a read of them that fails is taken as none.
          const was = yield* Effect.catchCause(
            Effect.map(store.meta(SWEEP_FAILING), (row) => Option.flatMap(row, decodeSweepFailing)),
            () => Effect.succeed(Option.none<SweepFailing>()),
          );
          // What this one waits if it fails too: a minute, doubled with each in a row.
          const wait = retryWait(
            Option.match(was, { onNone: () => 1, onSome: (f) => f.count + 1 }),
          );
          const failures: {
            count: number;
            detail?: string;
            limited?: number;
            settled: Set<string>;
          } = { count: 0, settled: new Set() };
          let held = false;
          const planned = yield* Effect.exit(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const until = yield* limitKept;
              if (until > now) {
                held = true;
                return Option.some(heldUntil(until, now));
              }
              const owed = yield* owing;
              // The port's reads within the sweep's own time: none of a workspace's, it fails.
              const sweeper = Effect.flatMap(portNow(asked.value), (port) =>
                Option.isSome(port)
                  ? Effect.succeed(port.value.adapter)
                  : Effect.fail(new Error("the object holds no repository of a workspace's")),
              );
              return yield* runStackSweep(owed, now, sweeper, wait, failures);
            }).pipe(Effect.annotateLogs({ repoId })),
          );
          // From the clock as it ends, as the review's: never an alarm already past.
          const after = yield* Clock.currentTimeMillis;
          // GitHub's rate limit met: under the kept limit's ceiling, kept as the review keeps one,
          // and waited out as held.
          const limit =
            failures.limited === undefined ? undefined : limitCeiling(failures.limited, after);
          if (limit !== undefined) held = true;
          // Held, it failed nothing of its own, whatever else in its pass failed.
          const failed = !held && (Exit.isFailure(planned) || failures.count > 0);
          const next =
            limit !== undefined
              ? heldUntil(limit, after)
              : Exit.isSuccess(planned)
                ? Option.getOrNull(planned.value)
                : after + wait;
          // Held by the limit, it neither failed nor ran: its count stands as it was.
          const failing = held ? was : failingAfter(was, failed, after);
          yield* store.transaction(
            Effect.gen(function* () {
              if (limit !== undefined) yield* keepLimit(limit, after);
              // When it is next due, for the runs it saw still owing: a later alarm before it, those
              // runs the ones owing, sweeps nothing.
              if (Exit.isSuccess(owing)) {
                const runs = owing.value.filter((id) => !failures.settled.has(id));
                yield* store.setMeta(
                  SWEEP_NEXT,
                  next === null ? "" : JSON.stringify({ at: next, runs }),
                );
              }
              // Written only where it changed: none before and none now writes nothing.
              if (failing !== was && (Option.isSome(failing) || Option.isSome(was)))
                yield* store.setMeta(
                  SWEEP_FAILING,
                  Option.match(failing, { onNone: () => "", onSome: (f) => JSON.stringify(f) }),
                );
              // Only ever earlier than an alarm that stands (`alarms.pending`).
              const pending = yield* alarms.pending(after);
              const at = keepEarlier(next, pending.live);
              if (at !== null && at !== pending.at) yield* alarms.set(at);
            }),
          );
          if (failed && Option.isSome(failing)) {
            const f = failing.value;
            yield* (f.count >= FAILING_AFTER ? Effect.logError : Effect.logWarning)(
              f.count >= FAILING_AFTER
                ? "a repo's stack sweep keeps failing"
                : "a repo's stack sweep failed",
            ).pipe(
              Effect.annotateLogs({
                repoId,
                ...f,
                detail: Exit.isFailure(planned)
                  ? detail(planned.cause)
                  : `${failures.count} failed, the last: ${failures.detail ?? ""}`,
              }),
            );
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(world),
          Effect.catchCause((cause) =>
            Effect.ignoreCause(
              Effect.suspend(() =>
                Effect.logWarning("a repo's stack sweep could not be kept").pipe(
                  Effect.annotateLogs({ detail: detail(cause) }),
                ),
              ),
            ),
          ),
        );

      /**
       * The platform's alarm: what it ran, then the next alarm, set in one transaction with what
       * the repo's failures say. Whatever happened, the next is no sooner than `alarmAfter` allows.
       */
      const alarm = Semaphore.withPermit(
        alarmLock,
        Effect.gen(function* () {
          // As it begins, no alarm has been set, or left by its commit, since: one from here on
          // stands.
          setWhileRunning = false;
          armed = false;
          running = true;
          const exit = yield* Effect.exit(runAlarm);
          // What failed outside the steps: the workspace's records, read first, or a defect.
          const ran: Ran = Exit.isSuccess(exit)
            ? exit.value
            : {
                kind: "failed",
                failure: Option.exists(
                  Cause.findErrorOption(exit.cause),
                  (e) => (e as { _tag?: unknown })._tag === "StoreError",
                )
                  ? "store"
                  : "unrecorded",
                detail: detail(exit.cause),
              };
          const now = yield* Clock.currentTimeMillis;
          const failing = yield* store.transaction(
            Effect.gen(function* () {
              const was = Option.flatMap(yield* store.meta(FAILING), decodeFailing);
              const next = alarmAfter(now, ran, was);
              // Written only as it changes: an alarm that leaves it writes nothing.
              const row = Option.match(next.failing, { onNone: () => "", onSome: JSON.stringify });
              const before = Option.match(was, { onNone: () => "", onSome: JSON.stringify });
              if (row !== before) yield* store.setMeta(FAILING, row);
              // A pending alarm set while this one ran stands, however soon; any other is its own.
              const pending = yield* alarms.pending(now);
              const at = keepEarlier(next.at, pending.live);
              if (at !== null && at !== pending.at) yield* alarms.set(at);
              armed = at !== null;
              return next.failing;
            }),
          );
          const failed =
            ran.kind === "failed"
              ? ran.detail
              : ran.kind === "ran"
                ? ran.failing?.detail
                : undefined;
          if (failed !== undefined && Option.isSome(failing)) {
            const log = failing.value.count >= FAILING_AFTER ? Effect.logError : Effect.logWarning;
            yield* log(
              failing.value.count >= FAILING_AFTER
                ? "a repo's queue keeps failing"
                : "a repo's queue alarm failed",
            ).pipe(
              Effect.annotateLogs({
                ...failing.value,
                detail: failed,
              }),
            );
          }
          // Then the review's wake, after the queue's own commit: whatever it does, that stands.
          yield* Option.match(liveWake, {
            onNone: () => reviewStep(ran),
            onSome: (wake) =>
              reviewStep(ran).pipe(Effect.provideService(ReviewWake, { wake: Option.some(wake) })),
          });
          return ran;
        }).pipe(
          // The sweep last, while the handler still runs: an arming meanwhile sees it running.
          Effect.tap(sweepStep),
          timed,
          Effect.ensuring(
            Effect.sync(() => {
              running = false;
            }),
          ),
        ),
      );

      const read = (key: string) =>
        Effect.gen(function* () {
          const wokeAt = number(yield* store.meta(WOKE_AT));
          const ticks = number(yield* store.meta(TICKS));
          const failing = Option.flatMap(yield* store.meta(FAILING), decodeFailing);
          return {
            key: Option.getOrElse(yield* store.meta(QUEUE_KEY), () => key),
            wokeAt: Option.getOrNull(wokeAt),
            ticks: Option.getOrElse(ticks, () => 0),
            failing: Option.getOrNull(failing),
          };
        });
      /** Refused on a deployment: what only the dev routes ask. */
      const devOnly = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        dev ? effect : Effect.fail(new Store.StoreError({ message: "the dev routes are off" }));

      return {
        // One transaction each: the rows and the alarm commit together or not at all, and no
        // other call lands between them (it closes the input gate), so the state returned is
        // the state stored.
        wake: (key: string) =>
          devOnly(
            store.transaction(
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                yield* store.setMeta(QUEUE_KEY, key);
                yield* store.setMeta(WOKE_AT, String(now));
                const pending = yield* alarms.get;
                const alarmAt = nextAlarm(pending, now + TICK_AFTER_MS);
                if (alarmAt !== pending) yield* alarms.set(alarmAt);
                return { ...(yield* read(key)), alarmAt } satisfies RepoQueueState;
              }),
            ),
          ),
        status: (key: string) =>
          store.transaction(
            Effect.gen(function* () {
              const alarmAt = yield* alarms.get;
              return { ...(yield* read(key)), alarmAt } satisfies RepoQueueState;
            }),
          ),
        /**
         * A webhook delivery's message, as `QueueDoor` sends it: `Delivery.deliver`. Its facts and
         * the alarm they call for commit together; a delivery applied already sets the alarm too,
         * so one a crash cut short between the two is whole once GitHub sends it again.
         */
        /** A runner's notice of a job's end, as its text: what became of it (`jobNotice`). */
        notice: (text: string) =>
          jobNotice(text).pipe(
            Effect.tapCause((cause) =>
              Effect.logWarning("a runner's notice failed in its object").pipe(
                Effect.annotateLogs({ failure: failureTagOf(cause) }),
              ),
            ),
          ),
        deliver: (message: unknown) =>
          // A person's word on a PR, kept only where the deployment runs reviews and the queue
          // runs; with reviews off the switch is not read for it. The wake this delivery sets
          // for the queue is the alarm the review's wake takes it in.
          Effect.flatMap(
            Option.isSome(reviewRunners) ? switchOn : Effect.succeed(false),
            (replies) =>
              withDoorQueue((queue) =>
                provideStore(
                  deliver(
                    store,
                    alarms,
                    message,
                    (m) => handOver(queue, m),
                    Effect.gen(function* () {
                      const next = yield* queue.nextAlarm;
                      const now = yield* Clock.currentTimeMillis;
                      const pending = yield* alarms.pending(now);
                      const at = alarmForFact(yield* switchOn, next, pending.at, now, pending.live);
                      if (setsAlarm(at, pending.at)) yield* alarms.set(at);
                    }),
                    replies,
                  ),
                ),
              ),
          ).pipe(
            Effect.tapCause((cause) =>
              Effect.logError(`a delivery failed in its object: ${Cause.pretty(cause)}`),
            ),
          ),
        /**
         * The queue of repository `repoId` starts, the switch on, if it has no alarm yet: at
         * cutover, what was recorded while the switch was off, or a repo no delivery reached.
         */
        start: (repoId: number, delayMs: number) =>
          Effect.flatMap(switchOn, (running) =>
            running
              ? withDoorQueue((queue) =>
                  store.transaction(
                    Effect.gen(function* () {
                      const held = yield* store.meta(REPO_ID);
                      if (Option.isSome(held) && held.value !== String(repoId)) {
                        return "refused" satisfies Started;
                      }
                      if (Option.isNone(held)) yield* store.setMeta(REPO_ID, String(repoId));
                      const pending = yield* alarms.get;
                      // A later alarm brought to the review work due sooner.
                      if (pending !== null) {
                        yield* armForReviews;
                        return "armed" satisfies Started;
                      }
                      if (Option.isNone(yield* queue.nextAlarm)) yield* queue.wake;
                      const now = yield* Clock.currentTimeMillis;
                      yield* alarms.set(now + Math.max(0, delayMs));
                      return "started" satisfies Started;
                    }),
                  ),
                )
              : Effect.succeed("off" satisfies Started),
          ),
        /**
         * Where the start run stopped, kept in an object of its own (`START_OBJECT`): refused by a
         * repo's object, which a delivery or a start named.
         */
        startCursor: () =>
          store.transaction(
            Effect.gen(function* () {
              if (Option.isSome(yield* store.meta(REPO_ID))) {
                return yield* new Store.StoreError({ message: "a repo's object keeps no cursor" });
              }
              return Option.getOrNull(yield* store.meta(START_CURSOR));
            }),
          ),
        setStartCursor: (cursor: string) =>
          store.transaction(
            Effect.gen(function* () {
              if (Option.isSome(yield* store.meta(REPO_ID))) {
                return yield* new Store.StoreError({ message: "a repo's object keeps no cursor" });
              }
              yield* store.setMeta(START_CURSOR, cursor);
            }),
          ),
        /** What the door's messages left here. Read only; the dev route serves it. */
        door: () => devOnly(provideStore(store.transaction(view(alarms)))),
        /** The repository's lanes as the queue's route shows them, under the name it asked by. */
        lanes: (repo: string) =>
          Option.match(RepoName.parse(repo), {
            onNone: () => Effect.succeed([]),
            onSome: (name) =>
              provideStore(
                store.transaction(
                  Effect.gen(function* () {
                    const lanes = yield* repoLanes(name);
                    const failing = Option.flatMap(yield* store.meta(FAILING), decodeFailing);
                    return lanesSaying(repo, lanes, failing);
                  }),
                ),
              ),
          }),
        /**
         * Its lanes, as `lanes` answers them, and the last exits of `prs`, from one transaction:
         * what a PR's status reads (`objectRead`).
         */
        read: (repoId: number, repo: string, prs: ReadonlyArray<number>) =>
          provideStore(store.transaction(objectRead(repoId, repo, prs))),
        /** Its queue events, newest first, of `pr` or of all, at most `limit` (`queueEvents`). */
        events: (repoId: number, pr: number | null, limit: number) =>
          provideStore(store.transaction(objectEvents(repoId, Option.fromNullishOr(pr), limit))),
        /** What `next_need` reads of PR `pr` (`objectNeed`), from one transaction. */
        need: (repoId: number, repo: string, pr: number, limit: number) =>
          provideStore(store.transaction(objectNeed(repoId, repo, pr, limit))),
        /** PR `pr`'s review of `head`, or its newest (`objectReview`). */
        review: (repoId: number, repo: string, pr: number, head: string | null) =>
          provideStore(store.transaction(objectReview(repoId, repo, pr, head))),
        /** Its author's retry of PR `pr`'s failed review of `head` (`objectRetryForAuthor`). */
        retryForAuthor: (repoId: number, pr: number, head: string, trunk: string, max: number) =>
          provideStore(
            store.transaction(
              Effect.tap(objectRetryForAuthor(repoId, pr, head, trunk, max), (will) =>
                will ? armForReviews : Effect.void,
              ),
            ),
          ),
        /** Its author's retry of PR `pr`'s given-up post of `head` (`objectRetryPostForAuthor`). */
        retryPostForAuthor: (
          repoId: number,
          pr: number,
          head: string,
          trunk: string,
          max: number,
        ) =>
          provideStore(
            store.transaction(
              Effect.tap(objectRetryPostForAuthor(repoId, pr, head, trunk, max), (retried) =>
                retried === "done" ? Effect.andThen(tickForReviews, armForReviews) : Effect.void,
              ),
            ),
          ),
        alarm: () => Effect.asVoid(alarm),
        // A dev stack's test drives the object by hand: each refused elsewhere.
        /** Turns this object's queue off, or its sandbox, for a test. */
        devSet: (queue: "on" | "off", sandbox: "on" | "none") =>
          seamsOnly(
            store.transaction(
              Effect.gen(function* () {
                yield* store.setMeta(DEV_QUEUE, queue);
                yield* store.setMeta(DEV_SANDBOX, sandbox);
              }),
            ),
          ),
        /** Moves the queue's clock on by `ms`. */
        devAdvance: (ms: number) =>
          seamsOnly(
            Effect.gen(function* () {
              skew += ms;
              yield* store.setMeta(DEV_SKEW, String(skew));
            }),
          ),
        /** The platform's alarm, run now: the same handler, whatever the alarm's time. */
        devAlarm: () =>
          seamsOnly(
            Effect.map(alarm, (ran) => ({
              outcome: ran.kind,
              ran: ran.kind === "ran" ? ran.steps : [],
              activation,
            })),
          ),
        /** A job's result, as the sandbox would report it (`DevWire`-encoded). */
        devJobFinished: (id: string, result: unknown) =>
          seamsOnly(jobFact((queue) => queue.jobFinished(id, decode(result) as JobResult))),
        /** Drops the object's memory, as an eviction does: its storage stays. */
        devEvict: () =>
          seamsOnly(
            Effect.sync(() => {
              (state.raw as unknown as { abort: (reason: string) => void }).abort(
                "evicted by the dev route",
              );
            }),
          ),
        /** The store probe and the alarm's checks. Refused unless `mayProbe` allows it. */
        probe: () =>
          Effect.gen(function* () {
            const refusal = yield* provideStore(mayProbe(store, yield* devRoutesAtRuntime));
            if (refusal !== undefined) {
              return yield* new Store.StoreError({ message: `no probe: ${refusal}` });
            }
            const report = yield* provideStore(probe);
            const alarm = yield* alarmChecks(queueStore);
            return { ...report, checks: [...report.checks, ...alarm] } satisfies ProbeReport;
          }),
      };

      function seamsOnly<A, E, R>(effect: Effect.Effect<A, E, R>) {
        return Option.isSome(seams)
          ? effect
          : Effect.fail(new Store.StoreError({ message: "only a dev stack's test drives it" }));
      }

      function provideStore<A, E, R>(effect: Effect.Effect<A, E, R>) {
        return Effect.provide(effect, context);
      }
    }).pipe(Effect.orDie);
  }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseBinding)),
) {}
