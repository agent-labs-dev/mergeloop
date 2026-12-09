import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import * as Alchemy from "alchemy";
import * as Http from "alchemy/Http";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Database } from "./Database.ts";
import { DEV_ROUTES, devRoutesAtRuntime } from "./DevRoutes.ts";
import { ApiLive } from "./Http.ts";
import { PUBLIC_URL, publicUrlAtRuntime, publicUrlForStack } from "./PublicUrl.ts";
import RepoQueue from "./RepoQueue.ts";
import { RepoQueues } from "./RepoQueues.ts";
import { Workspaces } from "./Workspaces.ts";

export { DEV_ROUTES } from "./DevRoutes.ts";

/** Whether the stack being planned runs in dev (`alchemy dev`, `Test.make({ dev: true })`). */
const stackIsDev = Effect.serviceOption(Alchemy.AlchemyContext).pipe(
  Effect.map((context) => Option.isSome(context) && context.value.dev),
);

// `AlchemyContext` exists only while the stack is planned, and Alchemy binds no dev flag into
// the Worker, so `Alchemy.ALCHEMY_DEV` reads false inside workerd. The plan binds `DEV_ROUTES`
// and the running Worker reads it back; unset reads false, so the dev routes fail closed.
const devRoutes = Effect.gen(function* () {
  if ((yield* Alchemy.ALCHEMY_PHASE) === "plan") return yield* stackIsDev;
  return yield* devRoutesAtRuntime;
});

/** As `devRoutes`: at plan, what the plan binds; running, what it bound. */
const publicUrl = Effect.gen(function* () {
  if ((yield* Alchemy.ALCHEMY_PHASE) === "plan") return yield* publicUrlForStack(yield* stackIsDev);
  return yield* publicUrlAtRuntime;
});

/**
 * The Worker: the API, and later MCP and webhooks. Its constructor runs at plan time and once
 * per isolate: it binds resources and builds the services and the HTTP app, so a request only
 * runs the app's handler.
 */
export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  Effect.gen(function* () {
    const dev = yield* stackIsDev;
    return {
      main: import.meta.url,
      env: {
        [DEV_ROUTES]: dev ? "true" : "false",
        [PUBLIC_URL]: yield* publicUrlForStack(dev),
      },
    };
  }),
  Effect.gen(function* () {
    const d1 = yield* Cloudflare.D1.QueryDatabase(Database);
    const sql = yield* SQL.D1(d1);
    const queues = yield* RepoQueue;

    const services = Layer.mergeAll(
      Workspaces.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
      RepoQueues.durable(queues),
    );

    // Built on init's scope, which lives as long as the isolate. A `fetch` that is still an
    // Effect producing the handler would be run, and the app rebuilt, on every request.
    const fetch = yield* ApiLive({
      devRoutes: yield* devRoutes,
      publicUrl: yield* publicUrl,
    }).pipe(Layer.provide(services), Layer.provide(Http.Platform), HttpRouter.toHttpEffect);
    return { fetch };
  }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseBinding)),
) {}
