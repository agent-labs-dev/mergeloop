import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import * as Alchemy from "alchemy";
import * as Http from "alchemy/Http";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Database } from "./Database.ts";
import { DEV_ROUTES, devRoutesAtRuntime } from "./DevRoutes.ts";
import { ApiLive } from "./Http.ts";
import { PUBLIC_URL, publicUrlAtRuntime, publicUrlForStack } from "./PublicUrl.ts";
import RepoQueue from "./RepoQueue.ts";
import { RepoQueues } from "./RepoQueues.ts";
import {
  instanceDefaultsForStack,
  SECRET_KEY,
  SETUP_TOKEN,
  secretKeyAtRuntime,
  secretKeyForStack,
  setupTokenForStack,
} from "./Secrets.ts";
import { handlerServices, storesOn } from "./Services.ts";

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

/** As `publicUrl`, for the vault's master keys. */
const secretKey = Effect.gen(function* () {
  if ((yield* Alchemy.ALCHEMY_PHASE) === "plan") return yield* secretKeyForStack(yield* stackIsDev);
  return yield* secretKeyAtRuntime;
});

/**
 * The Worker: the API, MCP, and later webhooks. Its constructor runs at plan time and once per
 * isolate: it binds resources and builds the services and the HTTP app, so a request only runs
 * the app's handler.
 *
 * Bound: `MERGELOOP_PUBLIC_URL` and `MERGELOOP_DEV_ROUTES` as text; `MERGELOOP_SECRET_KEY`, and
 * `MERGELOOP_SETUP_TOKEN` when the deployer set one, as secrets; the deployment's repo defaults
 * (`MERGELOOP_LABEL` and the rest) as given. The database is `Database`, the workspace stores on
 * it; GitHub is reached with `fetch`.
 */
export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  Effect.gen(function* () {
    const dev = yield* stackIsDev;
    const setupToken = yield* setupTokenForStack;
    return {
      main: import.meta.url,
      env: {
        [DEV_ROUTES]: dev ? "true" : "false",
        [PUBLIC_URL]: yield* publicUrlForStack(dev),
        [SECRET_KEY]: yield* secretKeyForStack(dev),
        ...(Option.isSome(setupToken) ? { [SETUP_TOKEN]: setupToken.value } : {}),
        ...(yield* instanceDefaultsForStack),
      },
    };
  }),
  Effect.gen(function* () {
    const d1 = yield* Cloudflare.D1.QueryDatabase(Database);
    const sql = yield* SQL.D1(d1);
    const queues = yield* RepoQueue;

    const services = Layer.mergeAll(
      handlerServices({ publicUrl: yield* publicUrl, secretKey: yield* secretKey }),
      RepoQueues.durable(queues),
    ).pipe(Layer.provideMerge(storesOn(sql)));

    // Built on init's scope, which lives as long as the isolate. A `fetch` that is still an
    // Effect producing the handler would be run, and the app rebuilt, on every request.
    const fetch = yield* ApiLive({ devRoutes: yield* devRoutes }).pipe(
      Layer.provide(services),
      Layer.provide(Http.Platform),
      HttpRouter.toHttpEffect,
    );
    return { fetch };
  }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseBinding)),
) {}
