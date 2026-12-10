import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { RepoKey } from "@mergeloop/core";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type RepoQueue from "./RepoQueue.ts";
import { type RepoQueueState, TICK_AFTER_MS } from "./RepoQueue.ts";

// Alchemy (2.0.0-beta.88) types a stub method as the object's own method, so it carries the
// object's `RuntimeContext` requirement and hides the `RpcCallError` the call can fail with.
// The stub needs no `RuntimeContext` (`makeRpcStub` in @alchemy.run/cloudflare Workers/Rpc.ts);
// this states what the call really does. Retire it when the stub type stops mirroring them.
const rpc = <A>(call: Effect.Effect<A, never, RuntimeContext>): Effect.Effect<A> =>
  (call as unknown as Effect.Effect<A, unknown>).pipe(Effect.orDie);

/** Each repo's queue actor, by its key. */
export class RepoQueues extends Context.Service<
  RepoQueues,
  {
    readonly wake: (key: RepoKey) => Effect.Effect<RepoQueueState>;
    readonly status: (key: RepoKey) => Effect.Effect<RepoQueueState>;
  }
>()("@mergeloop/server/RepoQueues") {
  /** One Durable Object per repo, named by `RepoKey.toString()`. */
  static readonly durable = (queues: Cloudflare.DurableObject<RepoQueue>) => {
    const queue = (key: RepoKey) => queues.getByName(key.toString());
    return Layer.succeed(
      RepoQueues,
      RepoQueues.of({
        wake: (key) => rpc(queue(key).wake(key.toString())),
        status: (key) => rpc(queue(key).status(key.toString())),
      }),
    );
  };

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
          const now = Date.now();
          const next = { ...(yield* status(key)), wokeAt: now, alarmAt: now + TICK_AFTER_MS };
          queues.set(key.toString(), next);
          return next;
        }),
      status,
    });
  });
}
