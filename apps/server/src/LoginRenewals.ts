// The one writer of each workspace's ChatGPT login renewals: a durable object per installation,
// hosted by the Sandbox Worker beside the runners, and reached only by its binding. Every model
// call of the workspace, in any isolate, that finds its login due for renewal asks this object; the
// object reads the login again and renews it only if it is still due, one renewal at a time, so a
// refresh token, which the provider takes once, is never sent twice (`ModelCredentials`).
//
// The refresh and the vault's write run to their end inside the object whatever becomes of the
// caller, the write before the answer. What nothing can make safe is the object itself ending
// between the provider's answer and the write: the old refresh token is spent and the new one never
// stored. The workspace then has a login that cannot be renewed, and its next model call that
// needs a renewal is told to sign in again in the dashboard's settings.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { ModelCredentials, RenewalAnswer } from "@mergeloop/handlers";
import { Scope, type Vault } from "@mergeloop/vault";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { writerOver } from "./SandboxServices.ts";

export interface LoginRenewalsShape {
  /** Installation `installationId`'s login, renewed first if still due: what it found. */
  readonly renew: (installationId: number) => Effect.Effect<RenewalAnswer>;
}

export class LoginRenewals extends Cloudflare.DurableObject<LoginRenewals, LoginRenewalsShape>()(
  "LoginRenewals",
) {}

/** The object's name for an installation's writer: its id, and nothing else. */
export const writerName = (installationId: number) => String(installationId);

/** The object, over the writer's own credentials (`writerCredentials`), which `credentials` builds. */
export const loginRenewals = <R>(
  credentials: Effect.Effect<Context.Context<ModelCredentials | Vault>, never, R>,
) =>
  LoginRenewals.make(
    Effect.gen(function* () {
      const writer = writerOver(yield* credentials);
      return Effect.succeed({
        renew: (installationId: number) => writer(Scope.installation(installationId)),
      } satisfies LoginRenewalsShape);
    }),
  );

/** The writer as the Worker's calls reach it: by the installation of the login's scope. */
export const writerOf = (namespace: {
  readonly getByName: (name: string) => Pick<LoginRenewalsShape, "renew">;
}) => ({
  renew: (scope: Scope) =>
    scope._tag === "Installation"
      ? Effect.flatMap(
          Effect.try(() => namespace.getByName(writerName(scope.installationId))),
          (writer) => writer.renew(scope.installationId),
        )
      : Effect.fail(new Error("only a workspace's login is renewed")),
});
