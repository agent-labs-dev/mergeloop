// The Sandbox Worker: the job runners' and the job slots' objects, hosted here, and the gate, its
// default fetch, which every request a container sends reaches through its runner's intercepts
// (`@mergeloop/sandbox`'s `Worker.ts`). It has no public route: no `workers.dev` address and no
// route, so nothing reaches it but the runners' own intercepts and the objects' callers.
//
// Bound: `MERGELOOP_DEV_ROUTES` as text, `MERGELOOP_SECRET_KEY` as a secret (`Secrets.ts`); the
// database, the vault's rows on it; the queue the runners tell their results on; the two images,
// to the runners' object alone (`Images.ts`). Every ten minutes the slots' object runs a round of
// its reconcile, logged as the Api's runs are (`Runs.ts`).
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import { InstallationTokens } from "@mergeloop/github";
import type { ModelCredentials } from "@mergeloop/handlers";
import * as JobSlotsObject from "@mergeloop/sandbox/object";
import * as JobRunnerObject from "@mergeloop/sandbox/runner-object";
import * as SandboxWorker from "@mergeloop/sandbox/worker";
import { Vault } from "@mergeloop/vault";
import * as Alchemy from "alchemy";
import type * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Database } from "./Database.ts";
import { devRoutesAtRuntime } from "./DevRoutes.ts";
import { IMAGES } from "./Images.ts";
import { LoginRenewals, loginRenewals, writerOf } from "./LoginRenewals.ts";
import { once } from "./Runs.ts";
import {
  LoginWriter,
  mintFromVault,
  modelCredentials,
  workspaceCredential,
  writerCredentials,
} from "./SandboxServices.ts";
import { sandboxBindingsForStack, secretKeyAtRuntime, secretKeyForStack } from "./Secrets.ts";
import { storesOn } from "./Services.ts";

/** The queue each runner tells its results on, for the requesters' consumer. */
export const JobResults = Cloudflare.Queues.Queue("JobResults");

/** The slots' reconcile: every ten minutes, a round over every lease, within nine. */
export const SLOTS_CRON = "*/10 * * * *";
export const SLOTS_LIMIT = Duration.minutes(9);

/**
 * One round of the slots' reconcile, as the cron runs it: logged with its report (what it
 * released, kept and abandoned), or with its cause, or stopped at its limit. Alchemy's cron
 * source swallows a failure, so a round not logged here is not seen (`Runs.ts`).
 */
export const slotsRound = (slots: Parameters<typeof JobSlotsObject.round>[0]) =>
  once("slots-reconcile", JobSlotsObject.round(slots), SLOTS_LIMIT);

/** How long one invocation may compute: a long streamed model call is served within it. */
export const CPU_MS = 300_000;
/** The runtime's compatibility date, pinned rather than Alchemy's default of the day. */
export const COMPATIBILITY_DATE = "2026-11-17";

const stackIsDev = Effect.serviceOption(Alchemy.AlchemyContext).pipe(
  Effect.map((context) => Option.isSome(context) && context.value.dev),
);

/** As the Api's: at plan, the key the plan binds; running, the one it bound. */
const secretKey = Effect.gen(function* () {
  if ((yield* Alchemy.ALCHEMY_PHASE) === "plan") return yield* secretKeyForStack(yield* stackIsDev);
  return yield* secretKeyAtRuntime;
});

/** The vault over the database, with the deploy's master keys, and what reads it beside it. */
const overVault = <A, E>(services: Layer.Layer<A, E, Vault | HttpClient.HttpClient>) =>
  Effect.gen(function* () {
    const sql = yield* SQL.D1(yield* Cloudflare.D1.QueryDatabase(Database));
    const vault = Vault.layerFromKeys(yield* secretKey).pipe(
      Layer.provide(storesOn(sql)),
      Layer.orDie,
    );
    return yield* Layer.build(
      services.pipe(Layer.provideMerge(Layer.merge(vault, FetchHttpClient.layer))),
    );
  }).pipe(Effect.orDie);

/**
 * The Worker: declared before its implementation, so each object it hosts reaches the other as
 * this Worker's (`.from(Sandbox)`), the same namespace as its own, and neither waits on the other.
 */
export class Sandbox extends Cloudflare.Worker<
  Sandbox,
  Cloudflare.WorkerShape,
  JobRunnerObject.JobRunnerObject | JobSlotsObject.JobSlotsObject | LoginRenewals
>()("Sandbox") {}

/** The runners' bindings, bound inside their object: the slots, the App's mint, GitHub, the queue. */
const runnerBindings = Effect.gen(function* () {
  const context = yield* overVault(InstallationTokens.memory());
  const github = Effect.gen(function* () {
    return { app: yield* mintFromVault, http: yield* HttpClient.HttpClient };
  });
  return {
    slots: yield* JobSlotsObject.JobSlotsObject.from(Sandbox),
    ...(yield* Effect.provide(github, context)),
    queue: yield* Cloudflare.Queues.WriteQueue(JobResults),
  };
});

/** The proxy's credential: the vault's for the installation the props' runner holds, at the call. */
export const proxyCredential = (
  runners: SandboxWorker.Installations,
  context: Context.Context<ModelCredentials>,
) =>
  SandboxWorker.credentialOf(runners, (id, provider) =>
    Effect.provide(workspaceCredential(id, provider), context),
  );

/** Its props: its bindings, as the plan binds them and as it reads them back, and no address. */
export const sandboxProps = Effect.gen(function* () {
  const plan = (yield* Alchemy.ALCHEMY_PHASE) === "plan";
  const env = yield* sandboxBindingsForStack(plan ? yield* stackIsDev : yield* devRoutesAtRuntime);
  return {
    main: import.meta.url,
    env,
    workersDev: false,
    limits: { cpuMs: CPU_MS },
    compatibility: { date: COMPATIBILITY_DATE },
  };
});

const SandboxLive = Sandbox.make(
  sandboxProps,
  Effect.gen(function* () {
    const runners = yield* JobRunnerObject.JobRunnerObject;
    const slots = yield* JobSlotsObject.JobSlotsObject;
    yield* Cloudflare.Workers.cron(SLOTS_CRON, () => slotsRound(slots));
    // A workspace's login, where due, renewed by its one writer (`LoginRenewals.ts`).
    const writers = yield* LoginRenewals;
    const credential = proxyCredential(
      runners,
      yield* overVault(
        modelCredentials.pipe(Layer.provide(Layer.succeed(LoginWriter, writerOf(writers)))),
      ),
    );
    return { fetch: SandboxWorker.fetchOf(SandboxWorker.gateOf(runners, { credential })) };
  }).pipe(
    Effect.provide(JobRunnerObject.implementation(runnerBindings, IMAGES)),
    Effect.provide(JobSlotsObject.implementation(JobRunnerObject.JobRunnerObject.from(Sandbox))),
    Effect.provide(loginRenewals(overVault(writerCredentials))),
    Effect.provide(Cloudflare.D1.QueryDatabaseBinding),
    Effect.provide(Cloudflare.Queues.WriteQueueBinding),
    Effect.provide(Cloudflare.Workers.CronEventSourceLive),
  ),
);
export default SandboxLive;

/**
 * The Sandbox in the stack, in a deploy only: its images build with Docker, which a dev stack, and
 * the tests that run one, does without.
 */
export const sandboxUnlessDev = Effect.gen(function* () {
  const { dev } = yield* Alchemy.AlchemyContext;
  if (!dev) yield* Sandbox.pipe(Effect.provide(SandboxLive));
});
