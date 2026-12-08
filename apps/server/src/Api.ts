import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { Database } from "./Database.ts";
import { ApiLive } from "./Http.ts";
import RepoQueue from "./RepoQueue.ts";
import { RepoQueues } from "./RepoQueues.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The Worker: the API, and later MCP and webhooks. Its constructor runs at deploy time and in
 * each isolate, so it only binds resources and builds layers; requests run in `fetch`.
 */
export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  { main: import.meta.url },
  Effect.gen(function* () {
    const d1 = yield* Cloudflare.D1.QueryDatabase(Database);
    const sql = yield* SQL.D1(d1);
    const queues = yield* RepoQueue;

    const services = Layer.mergeAll(
      Workspaces.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
      RepoQueues.durable(queues),
    );

    return {
      fetch: ApiLive.pipe(
        Layer.provide(services),
        Layer.provide([HttpPlatform.layer, Etag.layer]),
        HttpRouter.toHttpEffect,
      ),
    };
  }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseBinding)),
) {}
