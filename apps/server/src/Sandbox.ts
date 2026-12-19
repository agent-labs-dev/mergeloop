// The Sandbox Worker: the job runners' and the job slots' objects, hosted here, and the gate, its
// default fetch, which every request a container sends reaches through its runner's intercepts
// (`@mergeloop/sandbox`'s `Worker.ts`). It has no public route: no `workers.dev` address and no
// route, so nothing reaches it but the runners' own intercepts and the objects' callers.
//
// Bound: `MERGELOOP_DEV_ROUTES` as text, `MERGELOOP_SECRET_KEY` as a secret (`Secrets.ts`); the
// database, the vault's rows on it; the queue the runners tell their results on; the two images,
// to the runners' object alone (`Images.ts`). Every ten minutes the slots' object runs a round of
// its reconcile.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import { InstallationTokens } from "@mergeloop/github";
import * as JobSlotsObject from "@mergeloop/sandbox/object";
import * as JobRunnerObject from "@mergeloop/sandbox/runner-object";
import * as SandboxWorker from "@mergeloop/sandbox/worker";
import { Vault } from "@mergeloop/vault";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Database } from "./Database.ts";
import { devRoutesAtRuntime } from "./DevRoutes.ts";
import { IMAGES } from "./Images.ts";
import { mintFromVault, modelCredentials, workspaceCredential } from "./SandboxServices.ts";
import { sandboxBindingsForStack, secretKeyAtRuntime, secretKeyForStack } from "./Secrets.ts";
import { storesOn } from "./Services.ts";

/** The queue each runner tells its results on, for the requesters' consumer. */
export const JobResults = Cloudflare.Queues.Queue("JobResults");

/** The slots' reconcile: every ten minutes, a round over every lease. */
export const SLOTS_CRON = "*/10 * * * *";

const stackIsDev = Effect.serviceOption(Alchemy.AlchemyContext).pipe(
  Effect.map((context) => Option.isSome(context) && context.value.dev),
);

/** As the Api's: at plan, the key the plan binds; running, the one it bound. */
const secretKey = Effect.gen(function* () {
  if ((yield* Alchemy.ALCHEMY_PHASE) === "plan") return yield* secretKeyForStack(yield* stackIsDev);
  return yield* secretKeyAtRuntime;
});

/**
 * The vault over the database, with the deploy's master keys, and what reads it: the App's mint
 * and the workspaces' model credentials. Built where it is bound: in the Worker's init, and in the
 * runners' object's.
 */
const vaultServices = Effect.gen(function* () {
  const sql = yield* SQL.D1(yield* Cloudflare.D1.QueryDatabase(Database));
  const vault = Vault.layerFromKeys(yield* secretKey).pipe(
    Layer.provide(storesOn(sql)),
    Layer.orDie,
  );
  const services = Layer.mergeAll(modelCredentials, InstallationTokens.memory()).pipe(
    Layer.provideMerge(Layer.merge(vault, FetchHttpClient.layer)),
  );
  return yield* Layer.build(services);
}).pipe(Effect.orDie);

/**
 * The Worker: declared before its implementation, so each object it hosts reaches the other as
 * this Worker's (`.from(Sandbox)`), the same namespace as its own, and neither waits on the other.
 */
export class Sandbox extends Cloudflare.Worker<
  Sandbox,
  Cloudflare.WorkerShape,
  JobRunnerObject.JobRunnerObject | JobSlotsObject.JobSlotsObject
>()("Sandbox") {}

/** The runners' bindings, bound inside their object: the slots, the App, GitHub and the queue. */
const runnerBindings = Effect.gen(function* () {
  const context = yield* vaultServices;
  const github = Effect.gen(function* () {
    return { app: yield* mintFromVault, http: yield* HttpClient.HttpClient };
  });
  return {
    slots: yield* JobSlotsObject.JobSlotsObject.from(Sandbox),
    ...(yield* Effect.provide(github, context)),
    queue: yield* Cloudflare.Queues.WriteQueue(JobResults),
  };
});

/** Its props: its bindings, as the plan binds them and as it reads them back, and no address. */
export const sandboxProps = Effect.gen(function* () {
  const plan = (yield* Alchemy.ALCHEMY_PHASE) === "plan";
  const env = yield* sandboxBindingsForStack(plan ? yield* stackIsDev : yield* devRoutesAtRuntime);
  return { main: import.meta.url, env, workersDev: false };
});

export default Sandbox.make(
  sandboxProps,
  Effect.gen(function* () {
    const runners = yield* JobRunnerObject.JobRunnerObject;
    const slots = yield* JobSlotsObject.JobSlotsObject;
    const context = yield* vaultServices;
    yield* Cloudflare.Workers.cron(SLOTS_CRON, () => JobSlotsObject.round(slots));
    const credential = SandboxWorker.credentialOf(runners, (id, provider) =>
      Effect.provide(workspaceCredential(id, provider), context),
    );
    return { fetch: SandboxWorker.fetchOf(SandboxWorker.gateOf(runners, { credential })) };
  }).pipe(
    Effect.provide(JobRunnerObject.implementation(runnerBindings, IMAGES)),
    Effect.provide(JobSlotsObject.implementation(JobRunnerObject.JobRunnerObject.from(Sandbox))),
    Effect.provide(Cloudflare.D1.QueryDatabaseBinding),
    Effect.provide(Cloudflare.Queues.WriteQueueBinding),
    Effect.provide(Cloudflare.Workers.CronEventSourceLive),
  ),
);
