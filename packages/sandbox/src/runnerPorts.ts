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
import type { App } from "@mergeloop/github";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as CH from "./containerHandles.ts";
import * as CP from "./containerPorts.ts";
import * as DeliverPort from "./deliverPort.ts";
import * as GitHubPorts from "./githubPorts.ts";
import type * as JO from "./JobRunnerObject.ts";
import * as SlotsPort from "./slotsPort.ts";
import * as Spec from "./spec.ts";

/** What the Worker binds the object to. */
export interface Bindings {
  /** The platform's client for each image bound to the object. */
  readonly clients: CH.Deps["clients"];
  readonly slots: SlotsPort.SlotsNamespace;
  readonly app: App["Service"];
  readonly http: HttpClient.HttpClient;
  readonly queue: DeliverPort.Queue;
}

/** The object's ports, over its own rows and record, the gate its handles register to. */
export const make =
  (bindings: Bindings, gate: CH.Deps["gate"]) =>
  (own: JO.Own): Effect.Effect<JO.Ports, never, RuntimeContext> =>
    Effect.gen(function* () {
      const handles = yield* CH.make({ clients: bindings.clients, gate });
      const containers = CP.make({ handles, job: own.job, row: own.containers });
      return {
        containers,
        slots: SlotsPort.make({ slots: bindings.slots, job: own.job, key: own.slotsKey }),
        ...GitHubPorts.make({ app: bindings.app, http: bindings.http, job: own.job }),
        deliver: DeliverPort.make(bindings.queue),
        specOf: Spec.jobSpecOf,
      };
    });
