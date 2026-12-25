// The routes only a dev stack serves (`ApiLive`): a deploy leaves them unrouted, so 404. They drive
// a repository's object by hand, by GitHub's id of the repository, and set a dev App. Here rather
// than `@mergeloop/api/dev`'s `DevGroup`, which names a repository by installation and name: an
// object has one name, its repository's id (`RepoQueues`), and only this Worker's own emulator
// test calls them. `RoutesApi` with these is `ServerDevApi`; `DevGroup` is not served.
import { exempt, group } from "@mergeloop/api";
import { QueueStatus, StoreProbe } from "@mergeloop/api/dev";
import { RoutesApi } from "@mergeloop/api/routes";
import { RepoName } from "@mergeloop/core";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import { Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { RepoQueueState } from "./RepoQueue.ts";
import { RepoQueues } from "./RepoQueues.ts";
import { START_EVERY_MS } from "./Runs.ts";

/** A repository id in a dev route: from 1, in decimal digits only. */
const RepoId: Schema.Codec<number, string> = Schema.String.check(Schema.isPattern(/^[0-9]+$/)).pipe(
  Schema.decodeTo(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    SchemaTransformation.numberFromString,
  ),
);

/** The App's credentials a dev stack takes webhooks under: none of it reaches GitHub. */
export const devApp = (webhookSecret: string, pem = "not a key") => ({
  id: 1,
  slug: "mergeloop-dev",
  client_id: "dev",
  client_secret: "dev",
  webhook_secret: webhookSecret,
  pem,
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
    HttpApiEndpoint.post("set", "/api/dev/repos/:repo_id/set", {
      params: RepoParams,
      payload: Schema.Struct({
        queue: Schema.Literals(["on", "off"]),
        sandbox: Schema.Literals(["on", "none"]),
      }),
      success: HttpApiSchema.NoContent,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.post("advance", "/api/dev/repos/:repo_id/advance", {
      params: RepoParams,
      payload: Schema.Struct({
        ms: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1e10 })),
      }),
      success: HttpApiSchema.NoContent,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.post("alarm", "/api/dev/repos/:repo_id/alarm", {
      params: RepoParams,
      success: Schema.Struct({
        outcome: Schema.String,
        ran: Schema.Array(Schema.String),
        activation: Schema.String,
      }),
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.post("jobFinished", "/api/dev/repos/:repo_id/job-finished", {
      params: RepoParams,
      payload: Schema.Struct({ id: Schema.String, result: Schema.Json }),
      success: HttpApiSchema.NoContent,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.post("evict", "/api/dev/repos/:repo_id/evict", {
      params: RepoParams,
      success: HttpApiSchema.NoContent,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.get("lanes", "/api/dev/repos/:repo_id/lanes", {
      params: RepoParams,
      query: { repo: Schema.String },
      success: Schema.Json,
      error: [HttpApiError.ServiceUnavailable, HttpApiError.BadRequest],
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.post("record", "/api/dev/repos/:repo_id/record", {
      params: RepoParams,
      payload: Schema.Struct({ installation_id: Schema.Int, name: Schema.String }),
      success: HttpApiSchema.NoContent,
      error: [HttpApiError.ServiceUnavailable, HttpApiError.BadRequest],
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.post("start", "/api/dev/repos/:repo_id/start", {
      params: RepoParams,
      success: Schema.String,
      error: HttpApiError.ServiceUnavailable,
    }),
    DEV,
  ),
  exempt(
    HttpApiEndpoint.post("webhookSecret", "/api/dev/webhook-secret", {
      payload: Schema.Struct({
        secret: Schema.NullOr(Schema.String),
        pem: Schema.optionalKey(Schema.String),
      }),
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
    const workspaces = yield* Workspaces;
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
        .handle("set", ({ params, payload }) =>
          queues.dev(params.repo_id).set(payload.queue, payload.sandbox).pipe(unavailable),
        )
        .handle("advance", ({ params, payload }) =>
          queues.dev(params.repo_id).advance(payload.ms).pipe(unavailable),
        )
        .handle("alarm", ({ params }) => queues.dev(params.repo_id).alarm.pipe(unavailable))
        .handle("jobFinished", ({ params, payload }) =>
          queues.dev(params.repo_id).jobFinished(payload.id, payload.result).pipe(unavailable),
        )
        // The object's abort fails the call that made it: evicted, as asked.
        .handle("evict", ({ params }) => Effect.ignore(queues.dev(params.repo_id).evict))
        .handle("lanes", ({ params, query }) =>
          Option.match(RepoName.parse(query.repo), {
            onNone: () => Effect.fail(new HttpApiError.BadRequest()),
            onSome: (repo) =>
              queues.lanes(params.repo_id, repo).pipe(
                Effect.map((views) => JSON.parse(JSON.stringify(views)) as Schema.Json),
                unavailable,
              ),
          }),
        )
        // The workspace's live row of the repository, with its config file: what an alarm acts as.
        .handle("record", ({ params, payload }) =>
          Option.match(RepoName.parse(payload.name), {
            onNone: () => Effect.fail(new HttpApiError.BadRequest()),
            onSome: (name) =>
              Effect.flatMap(Clock.currentTimeMillis, (now) =>
                workspaces.setHasConfig(
                  payload.installation_id,
                  { repoId: params.repo_id, name },
                  true,
                  now,
                ),
              ).pipe(unavailable),
          }),
        )
        // What the start run asks of the repository's object (`Runs.startQueues`), its first alarm as
        // late as the run would set it: the test's own rounds run it first.
        .handle("start", ({ params }) =>
          queues.start(params.repo_id, START_EVERY_MS).pipe(unavailable),
        )
        // `null` takes the dev App away again, as a test that set one leaves the stack.
        .handle("webhookSecret", ({ payload }) =>
          (payload.secret === null
            ? Effect.asVoid(vault.delete(Scope.instance, GITHUB_APP))
            : vault.set(
                Scope.instance,
                GITHUB_APP,
                Redacted.make(JSON.stringify(devApp(payload.secret, payload.pem))),
              )
          ).pipe(unavailable),
        )
    );
  }),
);
