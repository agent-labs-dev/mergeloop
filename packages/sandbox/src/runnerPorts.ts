// The runner object's ports as the Sandbox Worker gives them: each the one port built for it, over
// the object's own rows and record (`JobRunnerObject.Own`) and the Worker's bindings.
// - containers: the container port (`containerPorts.ts`) over the handles (`containerHandles.ts`)
//   of the object's two images, its row the object's own;
// - slots: the slots port (`slotsPort.ts`) over the one slots object, its key row the object's own;
// - GitHub and credentials: `githubPorts.ts`, over the GitHub App;
// - deliver: the queue the requesters' consumer reads (`deliverPort.ts`);
// - the spec: the JobBox's, as the job program reads it (`spec.ts`).
// Done's check is not given: the object's own over its rows is used (`JobRunnerObject.ts`). Nothing
// here is a test's: a harness that fakes a port builds its own ports.
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as CB from "./containerBoot.ts";
import * as CH from "./containerHandles.ts";
import * as CP from "./containerPorts.ts";
import * as DeliverPort from "./deliverPort.ts";
import * as GitHubPorts from "./githubPorts.ts";
import * as JR from "./JobRunner.ts";
import type * as JO from "./JobRunnerObject.ts";
import * as SlotsPort from "./slotsPort.ts";
import * as Spec from "./spec.ts";

/** What the Worker binds the object to. */
export interface Bindings {
  /** The platform's client for each image bound to the object. */
  readonly clients: CH.Deps["clients"];
  readonly slots: SlotsPort.SlotsNamespace;
  readonly app: GitHubPorts.Deps["app"];
  readonly http: HttpClient.HttpClient;
  /** The queue's producer, whose sends run in the platform's context: the object's own. */
  readonly queue: DeliverPort.Queue<RuntimeContext>;
}

/**
 * The object's ports, over its own rows and record, the gate its handles register to; and its
 * wake (`containerBoot.ts`) over the same container port, unknown until the ports are built.
 */
export const make = (bindings: Bindings, gate: CH.Deps["gate"]) => {
  let wake: Effect.Effect<JR.Answer<boolean>> = Effect.succeed(JR.Unknown);
  const ports = (own: JO.Own): Effect.Effect<JO.Ports, never, RuntimeContext> =>
    Effect.gen(function* () {
      const runtime = yield* RuntimeContext;
      const handles = yield* CH.make({ clients: bindings.clients, gate });
      const deps: CP.Deps = {
        handles,
        job: own.job,
        row: own.containers,
        refused: (run) => own.startRefused(run.attempt, run.run),
      };
      const containers = CP.make(deps);
      wake = CB.woken(deps, containers);
      return {
        containers,
        slots: SlotsPort.make({ slots: bindings.slots, job: own.job, key: own.slotsKey }),
        ...GitHubPorts.make({ app: bindings.app, http: bindings.http, job: own.job }),
        deliver: DeliverPort.make({
          send: (body, options) =>
            Effect.provideService(bindings.queue.send(body, options), RuntimeContext, runtime),
        }),
        specOf: Spec.jobSpecOf,
      };
    });
  return { ports, wake: Effect.suspend(() => wake) };
};
