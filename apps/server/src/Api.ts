import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import { ROUTER_CONFIG } from "@mergeloop/handlers";
import * as Alchemy from "alchemy";
import * as Http from "alchemy/Http";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { Database } from "./Database.ts";
import { devRoutesAtRuntime } from "./DevRoutes.ts";
import { ApiLive } from "./Http.ts";
import { JobResults } from "./JobResults.ts";
import { webhookServices } from "./Mount.ts";
import { NOTICE_RETRIES, NOTICE_RETRY_DELAY, onNotice } from "./Notices.ts";
import { Site } from "./Page.ts";
import { publicUrlAtRuntime, publicUrlForStack } from "./PublicUrl.ts";
import { rateLimits } from "./RateLimits.ts";
import RepoQueue from "./RepoQueue.ts";
import { RepoQueues } from "./RepoQueues.ts";
import { CRONS, registerCrons } from "./Runs.ts";
import {
  bindingsAtRuntime,
  bindingsForStack,
  secretKeyAtRuntime,
  secretKeyForStack,
} from "./Secrets.ts";
import { handlerServices, pullStatusOver, storesOn } from "./Services.ts";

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
 * How long one invocation may compute, a repo object's alarm among them (the objects take their
 * Worker's limit): the platform's most, as the code bounds an alarm only by its wall time
 * (`ALARM_WALL_MS` and `REVIEW_WALL_MS`, 7 minutes together), which is past it.
 */
export const CPU_MS = 300_000;

/**
 * The Worker: the API, MCP, GitHub's webhook, and the crons of `Runs.ts`. Its constructor runs at
 * plan time and once per isolate: it binds resources (the crons too) and builds the services and
 * the HTTP app, so a request only runs the app's handler, and a cron only its run.
 *
 * Bound: `MERGELOOP_PUBLIC_URL` and `MERGELOOP_DEV_ROUTES` as text; `MERGELOOP_SECRET_KEY`, and
 * `MERGELOOP_SETUP_TOKEN` when the deployer set one, as secrets; the deployment's repo defaults
 * (`MERGELOOP_LABEL` and the rest) as given. The database is `Database`, the workspace stores on
 * it; GitHub is reached with `fetch`.
 */
export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  Effect.gen(function* () {
    // This runs running too, where no `AlchemyContext` says the stack is dev: there the
    // bindings' checks read dev from the dev routes the plan bound, as every other read does.
    const plan = (yield* Alchemy.ALCHEMY_PHASE) === "plan";
    const env = plan ? yield* bindingsForStack(yield* stackIsDev) : yield* bindingsAtRuntime;
    // The dashboard, built by the deploy and uploaded as the Worker's assets (`Dashboard.ts`).
    // Not under `alchemy dev`, where `vite dev` serves it, and not as the Worker runs.
    const limits = { cpuMs: CPU_MS };
    if (!plan || (yield* stackIsDev)) return { main: import.meta.url, env, limits };
    // Loaded at plan alone: the Worker's bundle carries it as a chunk it never loads.
    const { dashboardAssets } = yield* Effect.promise(() => import("./Dashboard.ts"));
    return { main: import.meta.url, env, limits, assets: yield* dashboardAssets() };
  }),
  Effect.gen(function* () {
    const plan = (yield* Alchemy.ALCHEMY_PHASE) === "plan";
    const d1 = yield* Cloudflare.D1.QueryDatabase(Database);
    // The deployment's rate-limit bindings, and the limiter over them (`RateLimits.ts`).
    const url = yield* publicUrl;
    const limiter = yield* rateLimits(url);
    const sql = yield* SQL.D1(d1);
    const queues = yield* RepoQueue;

    const services = webhookServices.pipe(
      Layer.provideMerge(pullStatusOver(url)),
      Layer.provideMerge(
        Layer.mergeAll(
          handlerServices({ publicUrl: url, secretKey: yield* secretKey, limiter }),
          Layer.merge(RepoQueues.lanes, RepoQueues.wake).pipe(
            Layer.provideMerge(RepoQueues.durable(queues)),
          ),
        ),
      ),
      Layer.provideMerge(storesOn(sql)),
    );
    // Built once, on init's scope, which lives as long as the isolate: the app and the crons
    // share it. A `fetch` that is still an Effect producing the handler would be run, and the
    // app rebuilt, on every request.
    const context = yield* Layer.build(services);
    // The dashboard's page: its assets are the `ASSETS` binding of the deploy (`Dashboard.ts`),
    // read as each request comes, as the Worker's environment fills in at exec.
    const env = yield* Cloudflare.Workers.WorkerEnvironment;
    const site = Layer.succeed(Site, { publicUrl: url, assets: () => env.ASSETS });
    const fetch = yield* ApiLive({ devRoutes: yield* devRoutes }).pipe(
      Layer.provide(Layer.succeedContext(context)),
      Layer.provide(site),
      Layer.provide(Http.Platform),
      HttpRouter.toHttpEffect,
      // The router reads its options where `toHttpEffect` runs; `prefixes` reads the same.
      Effect.provideService(HttpRouter.RouterConfig, ROUTER_CONFIG),
    );
    // Each on its own schedule, bound to the Worker at plan, each invocation one bounded run.
    yield* registerCrons(CRONS, context);
    // The runners' notices of jobs' ends, outside dev, as the Sandbox is deployed: each forwarded
    // to its repository's object (`Notices.ts`).
    if (!(plan ? yield* stackIsDev : yield* devRoutesAtRuntime)) {
      const notice = onNotice(Context.get(context, RepoQueues));
      yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
        yield* JobResults,
        { maxRetries: NOTICE_RETRIES, retryDelay: NOTICE_RETRY_DELAY },
        (messages) => Stream.runForEach(messages, notice),
      );
    }
    return { fetch };
  }).pipe(
    Effect.provide(Cloudflare.D1.QueryDatabaseBinding),
    Effect.provide(Cloudflare.Workers.RateLimitBinding),
    Effect.provide(Cloudflare.Workers.CronEventSourceLive),
    Effect.provide(Cloudflare.Queues.EventSourceLive),
  ),
) {}
