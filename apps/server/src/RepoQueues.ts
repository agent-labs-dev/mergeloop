import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { RepoKey } from "@mergeloop/core";
import type { ProbeReport } from "@mergeloop/store/probe";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type RepoQueue from "./RepoQueue.ts";
import { nextAlarm, PROBE_OBJECT, type RepoQueueState, TICK_AFTER_MS } from "./RepoQueue.ts";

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

/** Each repo's queue actor, by its key. */
export class RepoQueues extends Context.Service<
  RepoQueues,
  {
    readonly wake: (key: RepoKey) => Effect.Effect<RepoQueueState, QueueUnavailable>;
    readonly status: (key: RepoKey) => Effect.Effect<RepoQueueState, QueueUnavailable>;
    /** Runs the store probe in an object of its own. Dev only: it writes. */
    readonly probe: Effect.Effect<ProbeReport, QueueUnavailable>;
  }
>()("@mergeloop/server/RepoQueues") {
  /** One Durable Object per repo, named by `RepoKey.toString()`. */
  static readonly durable = (queues: Cloudflare.DurableObject<RepoQueue>) =>
    Layer.succeed(
      RepoQueues,
      RepoQueues.of({
        wake: (key) =>
          rpc(key.toString())(() => queues.getByName(key.toString()).wake(key.toString())),
        status: (key) =>
          rpc(key.toString())(() => queues.getByName(key.toString()).status(key.toString())),
        probe: Effect.suspend(() =>
          rpc(PROBE_OBJECT)(() => queues.getByName(PROBE_OBJECT).probe()),
        ),
      }),
    );

  /** Queues held in memory, whose alarms never fire, for tests that need no Worker. */
  static readonly layerMemory = Layer.sync(RepoQueues, () => {
    const queues = new Map<string, RepoQueueState>();
    const status = (key: RepoKey) =>
      Effect.sync(
        () =>
          queues.get(key.toString()) ?? {
            key: key.toString(),
            wokeAt: null,
            alarmAt: null,
            ticks: 0,
          },
      );
    return RepoQueues.of({
      wake: (key) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const before = yield* status(key);
          const next = {
            ...before,
            wokeAt: now,
            alarmAt: nextAlarm(before.alarmAt, now + TICK_AFTER_MS),
          };
          queues.set(key.toString(), next);
          return next;
        }),
      status,
      probe: Effect.fail(new QueueUnavailable({ key: PROBE_OBJECT, cause: "no SQLite in memory" })),
    });
  });

  /** Every call fails as an unreachable actor does, for tests of the 503 path. */
  static readonly layerUnavailable = Layer.succeed(
    RepoQueues,
    RepoQueues.of({
      wake: (key) => Effect.fail(new QueueUnavailable({ key: key.toString(), cause: "down" })),
      status: (key) => Effect.fail(new QueueUnavailable({ key: key.toString(), cause: "down" })),
      probe: Effect.fail(new QueueUnavailable({ key: PROBE_OBJECT, cause: "down" })),
    }),
  );
}
