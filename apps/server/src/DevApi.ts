// The routes only a dev stack serves (`ApiLive`): a deploy leaves them unrouted, so 404. They drive
// a repository's object by hand, by GitHub's id of the repository, and set a dev App. Here rather
// than `@mergeloop/api/dev`'s `DevGroup`, which names a repository by installation and name: an
// object has one name, its repository's id (`RepoQueues`), and only this Worker's own emulator
// test calls them. `RoutesApi` with these is `ServerDevApi`; `DevGroup` is not served.
import { exempt, group } from "@mergeloop/api";
import { QueueStatus, StoreProbe } from "@mergeloop/api/dev";
import { RoutesApi } from "@mergeloop/api/routes";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { RepoQueueState } from "./RepoQueue.ts";
import { RepoQueues } from "./RepoQueues.ts";

/** A repository id in a dev route: from 1, in decimal digits only. */
const RepoId: Schema.Codec<number, string> = Schema.String.check(Schema.isPattern(/^[0-9]+$/)).pipe(
  Schema.decodeTo(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    SchemaTransformation.numberFromString,
  ),
);

/** The App's credentials a dev stack takes webhooks under: none of it reaches GitHub. */
export const devApp = (webhookSecret: string) => ({
  id: 1,
  slug: "mergeloop-dev",
  client_id: "dev",
  client_secret: "dev",
  webhook_secret: webhookSecret,
  pem: "not a key",
  owner: "dev",
  html_url: "http://localhost/apps/mergeloop-dev",
});

const DEV = "Only a dev stack serves it: it drives a repository's object by hand, with no auth.";

const RepoParams = { repo_id: RepoId };

export class DevGroup extends group(
  "dev",
  exempt(
    HttpApiEndpoint.post("wake", "/api/dev/repos/:repo_id/wake", {
      params: RepoParams,
      success: QueueStatus,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.get("queue", "/api/dev/repos/:repo_id/queue", {
      params: RepoParams,
      success: QueueStatus,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.post("storeProbe", "/api/dev/store-probe", {
      success: StoreProbe,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.get("door", "/api/dev/repos/:repo_id/door", {
      params: RepoParams,
      success: Schema.Json,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.post("webhookSecret", "/api/dev/webhook-secret", {
      payload: Schema.Struct({ secret: Schema.NullOr(Schema.String) }),
      success: HttpApiSchema.NoContent,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
) {}

/** `RoutesApi` with the dev routes: what a dev stack serves. */
export const ServerDevApi = RoutesApi.add(DevGroup);

const unavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) => Effect.logWarning("dependency unavailable", error)),
    Effect.mapError(() => new HttpApiError.ServiceUnavailable()),
  );

const status = (s: RepoQueueState) =>
  new QueueStatus({ key: s.key, woke_at: s.wokeAt, alarm_at: s.alarmAt, ticks: s.ticks });

export const DevLive = HttpApiBuilder.group(
  ServerDevApi,
  "dev",
  Effect.fn(function* (handlers) {
    const queues = yield* RepoQueues;
    const vault = yield* Vault;
    return (
      handlers
        .handle("wake", ({ params }) =>
          queues.wake(params.repo_id).pipe(Effect.map(status), unavailable),
        )
        .handle("queue", ({ params }) =>
          queues.status(params.repo_id).pipe(Effect.map(status), unavailable),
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
        )
        .handle("door", ({ params }) =>
          queues.door(params.repo_id).pipe(
            Effect.map((view) => JSON.parse(JSON.stringify(view)) as Schema.Json),
            unavailable,
          ),
        )
        // `null` takes the dev App away again, as a test that set one leaves the stack.
        .handle("webhookSecret", ({ payload }) =>
          (payload.secret === null
            ? Effect.asVoid(vault.delete(Scope.instance, GITHUB_APP))
            : vault.set(
                Scope.instance,
                GITHUB_APP,
                Redacted.make(JSON.stringify(devApp(payload.secret))),
              )
          ).pipe(unavailable),
        )
    );
  }),
);
