// The one writer per installation, as the Sandbox's objects hold them, in process for the tests:
// each installation's own `writerOver`, its work held as the object's `waitUntil` holds it (a
// fiber of its own, outliving its callers), and reached as the Worker's calls reach the objects.
import type { ModelCredentials, RenewalAnswer } from "@mergeloop/handlers";
import type { Scope, Vault } from "@mergeloop/vault";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { LoginWriter, writerOver } from "../src/SandboxServices.ts";

/** Work held past its callers: forked on its own, as `waitUntil` keeps it. */
export const held = (work: Effect.Effect<void>) => Effect.asVoid(Effect.forkDetach(work));

/** The writers over `credentials`, one per installation, as one `LoginWriter`. */
export const writersOver = (credentials: Context.Context<ModelCredentials | Vault>) => {
  const writers = new Map<number, (asked: number) => Effect.Effect<RenewalAnswer>>();
  const of = (id: number) => {
    let w = writers.get(id);
    if (w === undefined) {
      w = writerOver(id, credentials, held);
      writers.set(id, w);
    }
    return w;
  };
  return LoginWriter.of({
    renew: (scope: Scope) =>
      scope._tag === "Installation"
        ? of(scope.installationId)(scope.installationId)
        : Effect.die(new Error("only a workspace's login is renewed")),
  });
};
