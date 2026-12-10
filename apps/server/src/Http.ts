import { Health, MergeLoopApi, QueueStatus } from "@mergeloop/api";
import { RepoKey, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import pkg from "../package.json" with { type: "json" };
import type { RepoQueueState } from "./RepoQueue.ts";
import { RepoQueues } from "./RepoQueues.ts";
import { Workspaces } from "./Workspaces.ts";

const SystemLive = HttpApiBuilder.group(
  MergeLoopApi,
  "system",
  Effect.fn(function* (handlers) {
    const workspaces = yield* Workspaces;
    return handlers.handle("health", () =>
      workspaces.count.pipe(Effect.map((n) => new Health({ version: pkg.version, workspaces: n }))),
    );
  }),
);

// No queue state is read yet, so every PR is unknown.
const V1Live = HttpApiBuilder.group(MergeLoopApi, "v1", (handlers) =>
  handlers.handle("pull", () => Effect.fail(new HttpApiError.NotFound())),
);

const status = (s: RepoQueueState) =>
  new QueueStatus({ key: s.key, woke_at: s.wokeAt, alarm_at: s.alarmAt, ticks: s.ticks });

const DevLive = HttpApiBuilder.group(
  MergeLoopApi,
  "dev",
  Effect.fn(function* (handlers) {
    const queues = yield* RepoQueues;
    const key = (p: { installation: number; owner: string; name: string }) =>
      new RepoKey({
        installationId: p.installation,
        repo: new RepoName({ owner: p.owner, name: p.name }),
      });
    return handlers
      .handle("wake", ({ params }) => queues.wake(key(params)).pipe(Effect.map(status)))
      .handle("queue", ({ params }) => queues.status(key(params)).pipe(Effect.map(status)));
  }),
);

/** Every group's handlers, needing only `Workspaces` and `RepoQueues`. */
export const Handlers = Layer.mergeAll(SystemLive, V1Live, DevLive);

/** The whole `MergeLoopApi`, ready for `HttpRouter.toHttpEffect`. */
export const ApiLive = HttpApiBuilder.layer(MergeLoopApi).pipe(Layer.provide(Handlers));
