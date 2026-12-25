// The job runner's Durable Object, as Alchemy's Effect-native object builds it: its rows in the
// object's SQLite (`JobRunnerRows.ts`), its alarm in the object's storage, and the runner
// (`JobRunner.ts`) over them, given the ports the object reaches the world through.
//
// Time: the machine judges every event by the object's clock when the event arrives, never by
// anything a caller says.
//
// The object class is declared here with the calls it answers; its implementation needs what the
// Worker binds (`runnerPorts.ts`), so the Worker that hosts it provides it (`implementation`).
import * as Cloudflare from "@alchemy.run/cloudflare";
import { fromContainer } from "@alchemy.run/cloudflare/Containers/ContainerClient";
import type * as cf from "@cloudflare/workers-types";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as CheckPorts from "./checkPorts.ts";
import * as CB from "./containerBoot.ts";
import type * as CH from "./containerHandles.ts";
import type * as CP from "./containerPorts.ts";
import * as JR from "./JobRunner.ts";
import * as Rows from "./JobRunnerRows.ts";
import type * as Mailbox from "./mailbox.ts";
import type * as Models from "./models.ts";
import type * as O from "./RunnerObject.ts";
import type * as R from "./runner.ts";
import * as RP from "./runnerPorts.ts";
import type * as SP from "./slotsPort.ts";

/** Done's check, and the delivery's reading of what was handed back by the same check. */
type Check = Pick<JR.Ports, "check" | "handed">;

/**
 * The ports the object is given: the part store is its own rows, and done's check, unless given,
 * is the job program's own over them (`checkPorts.ts`). The check is given whole or not at all:
 * never one half beside the other's own.
 */
export type Ports = Omit<JR.Ports<Rows.StreamBody>, "parts" | "check" | "handed"> &
  (Check | { readonly check?: undefined; readonly handed?: undefined });

/** The object's ports: `ports`, its own check over its rows where `ports` gives none. */
export const withOwnCheck = (
  ports: Ports,
  rows: {
    readonly storage: Pick<JR.Storage, "transaction">;
    readonly parts: Pick<JR.Ports<Rows.StreamBody>["parts"], "read">;
  },
): Omit<JR.Ports<Rows.StreamBody>, "parts"> => {
  const check: Check =
    ports.check === undefined
      ? CheckPorts.make({ transaction: rows.storage.transaction, read: rows.parts.read })
      : { check: ports.check, handed: ports.handed };
  return { ...ports, ...check };
};

/** The object's own, that its ports are built over: its record, and its rows of its key and box. */
export interface Own {
  readonly job: Effect.Effect<R.Job | undefined>;
  readonly slotsKey: SP.KeyRow;
  readonly containers: CP.Deps["row"];
  /** The platform's word, after a start of `run` answered, that its container never ran. */
  readonly startRefused: (attempt: number, run: number) => Effect.Effect<void>;
}

/**
 * Activates the object: its rows, its alarm and its runner, given its ports or how to build them
 * over its own. Run inside the object's activation, with its `RuntimeContext`.
 */
export const activate = (
  state: Cloudflare.DurableObjectState["Service"],
  given: Ports | ((own: Own) => Effect.Effect<Ports, never, RuntimeContext>),
) =>
  Effect.gen(function* () {
    const runtime = yield* RuntimeContext;
    const native = state.raw as unknown as cf.DurableObjectState;
    const context = yield* Layer.buildWithScope(
      SqliteClient.layer({ storage: native.storage }),
      Scope.makeUnsafe(),
    );
    const rows = yield* Effect.provide(Rows.make, context);
    const inRuntime = <A>(e: Effect.Effect<A, never, RuntimeContext>) =>
      Effect.provideService(e, RuntimeContext, runtime);
    const alarm: O.Alarm = {
      get: Effect.map(inRuntime(state.storage.getAlarm()), (at) => at ?? null),
      set: (at) => inRuntime(state.storage.setAlarm(at)),
      delete: inRuntime(state.storage.deleteAlarm()),
    };
    let made:
      | {
          readonly job: Effect.Effect<R.Job | undefined>;
          readonly startRefused: (attempt: number, run: number) => Effect.Effect<void>;
        }
      | undefined;
    const own: Own = {
      job: Effect.suspend(() => made?.job ?? Effect.succeed(undefined)),
      slotsKey: rows.slotsKey,
      containers: rows.containers,
      startRefused: (attempt, run) =>
        Effect.suspend(() => made?.startRefused(attempt, run) ?? Effect.void),
    };
    const ports = typeof given === "function" ? yield* given(own) : given;
    const runner = yield* JR.make(rows.storage, alarm, {
      ...withOwnCheck(ports, rows),
      parts: rows.parts,
    });
    made = runner;
    return {
      ...runner,
      /** A part streamed from a request body, into this object's rows. */
      uploadStream: (
        caller: Mailbox.Caller,
        name: string,
        length: number | undefined,
        stream: ReadableStream<Uint8Array>,
      ) => runner.upload(caller, name, length, Rows.streamBody(stream)),
      /** A stored part's bytes, streamed a chunk at a time. */
      readStream: rows.readStream,
    };
  });

type Activated = Effect.Success<ReturnType<typeof activate>>;

/** What the object answers: its requester's calls, the gate's, the slots', and its alarm. */
export type JobRunnerShape = Pick<
  Activated,
  | "start"
  | "cancel"
  | "ack"
  | "result"
  | "grant"
  | "responseBytes"
  | "denied"
  | "spec"
  | "uploadStream"
  | "done"
  | "publisher"
  | "publisherMay"
  | "readStream"
  | "confirm"
  | "reconcile"
  | "destroy"
> & {
  readonly status: () => Activated["status"];
  readonly alarm: () => Activated["alarm"];
  /** The installation of the job the object holds, if any: whose credential the proxy uses. */
  readonly installation: () => Effect.Effect<number | undefined>;
} & Models.Runner<never>;

export class JobRunnerObject extends Cloudflare.DurableObject<JobRunnerObject, JobRunnerShape>()(
  "JobRunner",
  // Its calls' typed failures, so a caller across the object's boundary gets each as its class.
  { errors: [JR.InvalidRequest, JR.DeliveryUnreadable, JR.Unanswered] },
) {}

/** The model proxy's record of a run, kept by the runner (`models.ts`): the object's calls for it. */
export const proxyCalls = (
  runner: Pick<Effect.Success<ReturnType<typeof JR.make>>, "access" | "meter">,
): Models.Runner<never> => ({
  proxyAccess: runner.access,
  proxyAdmit: runner.meter.admit,
  proxyWithdraw: runner.meter.withdraw,
  proxySettle: runner.meter.settle,
  proxyCut: runner.meter.cut,
  proxyAnswered: runner.meter.answered,
  proxyEvent: runner.meter.event,
  proxyEnded: runner.meter.ended,
});

/** The installation of the job `runner` holds, if any, read at each call. */
export const installationOf =
  (runner: Pick<Effect.Success<ReturnType<typeof JR.make>>, "job">) => () =>
    Effect.map(runner.job, (job) => job?.request.installationId);

/** The Worker's own default fetch, the gate, as a binding handed `props` with each request. */
export const gateOf =
  (state: Pick<Cloudflare.DurableObjectState["Service"], "exports">) => (props: object) =>
    Effect.suspend(() => {
      const gate = state.exports.default;
      return gate === undefined
        ? Effect.fail(new Error("the Worker's default fetch is not exported"))
        : gate({ props: { ...props } });
    });

/** A Durable Object-managed Container, as the object binds it: its id is its image's key. */
export type Image<Rq> = Effect.Effect<unknown, never, Rq> & { readonly "~alchemy/Id": string };

/**
 * The platform's client of each image, over the object's one container. Built with no environment
 * of the image's own: what Alchemy binds for a Container's starts (its account's id among it) is
 * never read, so a start's environment is the one its handle gives, empty (`containerHandles.ts`).
 */
export const clientsOf = (
  state: Pick<Cloudflare.DurableObjectState["Service"], "raw">,
  ids: Readonly<Record<R.Container, string>>,
): CH.Deps["clients"] => {
  const container = () => (state.raw as unknown as cf.DurableObjectState).container;
  return {
    jobbox: fromContainer(container, ids.jobbox),
    publisher: fromContainer(container, ids.publisher),
  };
};

/** What the Worker binds, with each image's client over the object's container (`clientsOf`). */
export const boundOf = (
  bound: Omit<RP.Bindings, "clients">,
  images: Readonly<Record<R.Container, { readonly "~alchemy/Id": string }>>,
  state: Pick<Cloudflare.DurableObjectState["Service"], "raw">,
): RP.Bindings => ({
  ...bound,
  clients: clientsOf(state, {
    jobbox: images.jobbox["~alchemy/Id"],
    publisher: images.publisher["~alchemy/Id"],
  }),
});

/**
 * What the object answers, each call its runner's own: but its alarm, which first runs the wake
 * of its running run's intercepts, and its job's installation, read at each call.
 */
export const shapeOf = (
  runner: Activated,
  wakes: { readonly alarm: Effect.Effect<void> },
): JobRunnerShape => ({
  start: runner.start,
  cancel: runner.cancel,
  ack: runner.ack,
  result: runner.result,
  status: () => runner.status,
  grant: runner.grant,
  responseBytes: runner.responseBytes,
  denied: runner.denied,
  spec: runner.spec,
  uploadStream: runner.uploadStream,
  done: runner.done,
  publisher: runner.publisher,
  publisherMay: runner.publisherMay,
  readStream: runner.readStream,
  confirm: runner.confirm,
  reconcile: runner.reconcile,
  destroy: runner.destroy,
  alarm: () => Effect.andThen(wakes.alarm, runner.alarm),
  installation: installationOf(runner),
  ...proxyCalls(runner),
});

/**
 * The object's construction, as `implementation` hands it to the platform: what the Worker binds,
 * both images bound to the object's class, and then, at each activation, the object over its own
 * rows and alarm, its ports each the one built for it (`runnerPorts.ts`), done's check its own.
 * Its containers' intercepts reach the Worker's own default fetch, the gate, with each
 * registration's props.
 */
export const build = <Rq, Ri>(
  bindings: Effect.Effect<Omit<RP.Bindings, "clients">, never, Rq>,
  images: Readonly<Record<R.Container, Image<Ri>>>,
) =>
  Effect.gen(function* () {
    const bound = yield* bindings;
    // Bound for their images alone: the handles these give read the environment Alchemy binds.
    yield* images.jobbox;
    yield* images.publisher;
    const state = yield* Cloudflare.DurableObjectState;
    const all = boundOf(bound, images, state);
    return Effect.gen(function* () {
      const built = RP.make(all, gateOf(state));
      const runner = yield* activate(state, built.ports);
      // Its running run's intercepts registered again, as it activates and at each alarm until
      // that is known done: never holding up its activation or its other calls.
      const wakes = CB.waking(built.wake);
      yield* wakes.activated;
      return shapeOf(runner, wakes);
    });
  });

/** The object, hosted by the Worker that binds it this way (`build`). */
export const implementation = <Rq, Ri>(
  bindings: Effect.Effect<Omit<RP.Bindings, "clients">, never, Rq>,
  images: Readonly<Record<R.Container, Image<Ri>>>,
) => JobRunnerObject.make(build(bindings, images));
