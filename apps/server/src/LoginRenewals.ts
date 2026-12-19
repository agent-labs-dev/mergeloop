// The one writer of each workspace's ChatGPT login renewals: a durable object per installation,
// named by its id, hosted by the Sandbox Worker beside the runners, and reached only by its
// binding. Every model call of the workspace, in any isolate, that finds its login due for renewal
// asks this object; the object reads the login again and renews it only if it is still due, one
// renewal at a time, which every caller awaits, so a refresh token, which the provider takes once,
// is never sent twice (`writerOver`).
//
// A renewal is the object's own work, kept past the request that started it (`waitUntil`): the
// refresh and the vault's write run to their end whatever becomes of the callers, the write before
// the answer. What nothing can make safe is the object itself ending between the provider's answer
// and the write: the old refresh token is spent and the new one never stored. The workspace then
// has a login that cannot be renewed, and its next model call that needs a renewal is told to sign
// in again in the dashboard's settings.
//
// What crosses the binding is the login's grant alone (`RenewalAnswer`): its access token, account
// and expiry, never its refresh token or its email.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { ModelCredentials, RenewalAnswer } from "@mergeloop/handlers";
import type { Scope, Vault } from "@mergeloop/vault";
import { RuntimeContext } from "alchemy/RuntimeContext";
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

/** Whether `id` is an installation's id: a positive safe integer. */
export const isInstallationId = (id: unknown): id is number =>
  typeof id === "number" && Number.isSafeInteger(id) && id > 0;

/** The object's name for an installation's writer: its id, and nothing else. */
export const writerName = (installationId: number) => String(installationId);

/** The installation an object is the writer of, by its name; none for a name that is no id's. */
export const installationOf = (name: string | undefined): number | undefined => {
  if (name === undefined || !/^[1-9][0-9]{0,15}$/.test(name)) return undefined;
  const id = Number(name);
  return isInstallationId(id) ? id : undefined;
};

/** What the object answers when asked for a login that is not its installation's. */
const misaddressed: RenewalAnswer = {
  _tag: "Failed",
  kind: "read",
  message: "another installation's login was asked of this writer",
};

/**
 * The object, over the writer's own credentials (`writerCredentials`), which `credentials` builds.
 * It writes the login of the installation its name is, and answers any other as misaddressed.
 */
export const loginRenewals = <R>(
  credentials: Effect.Effect<Context.Context<ModelCredentials | Vault>, never, R>,
) =>
  LoginRenewals.make(
    Effect.gen(function* () {
      const context = yield* credentials;
      // Each instance: its own name's installation, and the platform's keeping of its work.
      return Effect.gen(function* () {
        const state = yield* Cloudflare.DurableObjectState;
        const runtime = yield* RuntimeContext;
        const own = installationOf(state.id.name);
        const writer =
          own === undefined ? undefined : writerOver(own, context, (work) => state.waitUntil(work));
        return {
          renew: (installationId: number) =>
            writer === undefined
              ? Effect.succeed(misaddressed)
              : writer(installationId).pipe(Effect.provideService(RuntimeContext, runtime)),
        } satisfies LoginRenewalsShape;
      });
    }),
  );

/** The writer as the Worker's calls reach it: by the installation of the login's scope. */
export const writerOf = (namespace: {
  readonly getByName: (name: string) => Pick<LoginRenewalsShape, "renew">;
}) => ({
  renew: (scope: Scope) =>
    scope._tag === "Installation" && isInstallationId(scope.installationId)
      ? Effect.flatMap(
          Effect.try(() => namespace.getByName(writerName(scope.installationId))),
          (writer) => writer.renew(scope.installationId),
        )
      : Effect.fail(new Error("only a workspace's login is renewed")),
});
