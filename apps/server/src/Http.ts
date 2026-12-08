import { Health, MergeLoopApi } from "@mergeloop/api";
import { MergeLoopDevApi, QueueStatus, StoreProbe } from "@mergeloop/api/dev";
import { RepoKey, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import pkg from "../package.json" with { type: "json" };
import type { RepoQueueState } from "./RepoQueue.ts";
import { RepoQueues } from "./RepoQueues.ts";
import { Workspaces } from "./Workspaces.ts";

/** An infrastructure failure is the caller's to retry: 503, with the cause left in the log. */
const unavailable = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) => Effect.logWarning("dependency unavailable", error)),
    Effect.mapError(() => new HttpApiError.ServiceUnavailable()),
  );

const SystemLive = HttpApiBuilder.group(
  MergeLoopApi,
  "system",
  Effect.fn(function* (handlers) {
    const workspaces = yield* Workspaces;
    return handlers.handle("health", () =>
      workspaces.count.pipe(
        Effect.map((n) => new Health({ version: pkg.version, workspaces: n })),
        unavailable,
      ),
    );
  }),
);

// No installation is read yet, so MergeLoop is on no repo and every pull is not found. The real
// handler answers 200 with null `queue`, `merged` and `ejected` for a PR never queued.
const V1Live = HttpApiBuilder.group(MergeLoopApi, "v1", (handlers) =>
  handlers.handle("pull", () => Effect.fail(new HttpApiError.NotFound())),
);

const status = (s: RepoQueueState) =>
  new QueueStatus({ key: s.key, woke_at: s.wokeAt, alarm_at: s.alarmAt, ticks: s.ticks });

const DevLive = HttpApiBuilder.group(
  MergeLoopDevApi,
  "dev",
  Effect.fn(function* (handlers) {
    const queues = yield* RepoQueues;
    const key = (p: { installation: number; owner: string; name: string }) =>
      new RepoKey({
        installationId: p.installation,
        repo: new RepoName({ owner: p.owner, name: p.name }),
      });
    return handlers
      .handle("wake", ({ params }) =>
        queues.wake(key(params)).pipe(Effect.map(status), unavailable),
      )
      .handle("queue", ({ params }) =>
        queues.status(key(params)).pipe(Effect.map(status), unavailable),
      )
      .handle("storeProbe", () =>
        queues.probe.pipe(
          Effect.map(
            ({ checks, limits }) =>
              new StoreProbe({
                checks,
                limits: {
                  value: limits.value,
                  row: limits.row,
                  bound_parameters: limits.boundParameters,
                  statement: limits.statement,
                  statement_100kib: limits.statement100KiB,
                  store_row_limit: limits.storeRowLimit,
                },
              }),
          ),
          unavailable,
        ),
      );
  }),
);

/** The production groups' handlers, needing only `Workspaces`. */
export const Handlers = Layer.mergeAll(SystemLive, V1Live);

/** The dev group's handlers too, needing `RepoQueues` as well. */
export const DevHandlers = Layer.mergeAll(Handlers, DevLive);

/**
 * The API as a router layer, ready for `HttpRouter.toHttpEffect`. Only `devRoutes` serves
 * `/api/dev/*`; without it those paths are unrouted, so 404.
 */
export const ApiLive = (options: { readonly devRoutes: boolean }) =>
  options.devRoutes
    ? HttpApiBuilder.layer(MergeLoopDevApi).pipe(Layer.provide(DevHandlers))
    : HttpApiBuilder.layer(MergeLoopApi).pipe(Layer.provide(Handlers));
