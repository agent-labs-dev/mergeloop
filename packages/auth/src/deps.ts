// What every flow reads: the services `AppState` held for `crates/web/src/auth.rs`, gathered once
// when `Auth`'s layer is built.
import type { User } from "@mergeloop/github";
import { User as GitHubUser } from "@mergeloop/github";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import { Sessions, Workspaces } from "@mergeloop/workspace";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { AppBudget } from "./appBudget.ts";
import { AuthConfig, SetupToken } from "./config.ts";
import { AuthInternal, type AuthLimited, internal } from "./errors.ts";
import { Limiter } from "./Limiter.ts";
import { Seen } from "./Seen.ts";

export interface Deps {
  readonly sessions: Context.Service.Shape<typeof Sessions>;
  readonly workspaces: Context.Service.Shape<typeof Workspaces>;
  readonly vault: Context.Service.Shape<typeof Vault>;
  readonly seen: Context.Service.Shape<typeof Seen>;
  readonly config: Context.Service.Shape<typeof AuthConfig>;
  readonly setupToken: Context.Service.Shape<typeof SetupToken>;
  readonly http: HttpClient.HttpClient;
  /** The App's credential, spent for a caller (`appBudget.ts`). */
  readonly budget: AppBudget;
}

export type Services =
  | Sessions
  | Workspaces
  | Vault
  | Seen
  | AuthConfig
  | SetupToken
  | Limiter
  | HttpClient.HttpClient;

export const deps: Effect.Effect<Deps, never, Services> = Effect.gen(function* () {
  const vault = yield* Vault;
  const config = yield* AuthConfig;
  return {
    sessions: yield* Sessions,
    workspaces: yield* Workspaces,
    vault,
    seen: yield* Seen,
    config,
    setupToken: yield* SetupToken,
    http: yield* HttpClient.HttpClient,
    budget: {
      limiter: yield* Limiter,
      publicUrl: config.publicUrl,
      keyedDigest: vault.keyedDigest,
    },
  };
});

const decodeCredentials = Schema.decodeUnknownEffect(
  Schema.fromJsonString(GitHubUser.AppCredentials),
);

/** The GitHub App: the hosted one, or the one the vault keeps. `None` before it exists. */
export const appCredentials = (
  d: Deps,
): Effect.Effect<Option.Option<User.AppCredentials>, AuthInternal | AuthLimited> =>
  Option.match(d.config.hostedApp, {
    onSome: (app) => Effect.succeed(Option.some(app)),
    onNone: () =>
      d.vault.get(Scope.instance, GITHUB_APP).pipe(
        Effect.mapError(internal),
        Effect.flatMap((read) =>
          Option.match(read, {
            onNone: () => Effect.succeed(Option.none()),
            onSome: (r) =>
              decodeCredentials(Redacted.value(r.value)).pipe(
                Effect.map(Option.some),
                // The parse error would quote the JSON, which holds the App's secrets.
                Effect.mapError(
                  () => new AuthInternal({ reason: "the stored GitHub App does not parse" }),
                ),
              ),
          }),
        ),
      ),
  });
