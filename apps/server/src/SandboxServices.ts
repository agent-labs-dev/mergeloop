// What the Sandbox Worker's runners and model proxy read the vault for: the App's mint, as the vault
// keeps the App now, and each workspace's model credential.
import { App, GitHubFailed, InstallationTokens, User } from "@mergeloop/github";
import {
  answerOf,
  appKeyOf,
  ModelCredentials,
  ModelProviders,
  type RenewalAnswer,
  Renewals,
} from "@mergeloop/handlers";
import type { Credential, Provider } from "@mergeloop/proxy";
import {
  CHATGPT_LOGIN,
  GITHUB_APP,
  Scope,
  Vault,
  type Scope as VaultScope,
} from "@mergeloop/vault";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const decodeCredentials = Schema.decodeUnknownEffect(Schema.fromJsonString(User.AppCredentials));

/**
 * The App's mint, as the vault keeps the App at each call: an App made or its key replaced takes
 * at once. The App of one id and key is built once for the isolate (`InstallationTokens`). Before
 * there is an App, or with one that does not read, the mint fails as GitHub failing does: nothing
 * is known minted, and the runner tries again.
 */
export const mintFromVault: Effect.Effect<
  Pick<App["Service"], "mint">,
  never,
  Vault | HttpClient.HttpClient | InstallationTokens
> = Effect.gen(function* () {
  const vault = yield* Vault;
  const http = Layer.succeed(HttpClient.HttpClient, yield* HttpClient.HttpClient);
  const kept = yield* InstallationTokens;
  const current = Effect.gen(function* () {
    const stored = yield* Effect.mapError(
      vault.get(Scope.instance, GITHUB_APP),
      (e) => new GitHubFailed({ reason: `the vault: ${e._tag}` }),
    );
    if (Option.isNone(stored)) return yield* new GitHubFailed({ reason: "no GitHub App yet" });
    // The parse error would quote the JSON, which holds the App's secrets.
    const creds = yield* Effect.mapError(
      decodeCredentials(Redacted.value(stored.value.value)),
      () => new GitHubFailed({ reason: "the stored GitHub App does not parse" }),
    );
    const appKey = yield* appKeyOf(creds.id, creds.pem);
    return yield* kept.app(
      appKey,
      Effect.provide(
        App,
        App.layer({ appId: creds.id, privateKey: creds.pem }).pipe(Layer.provide(http)),
        { local: true },
      ),
    );
  });
  return {
    mint: (id, scope) =>
      Effect.flatMap(current, (app): ReturnType<App["Service"]["mint"]> => app.mint(id, scope)),
  };
});

/** The proxy's credential, as the workspace keeps it: its expiry is the store's, not the proxy's. */
export const forProxy = (c: Option.Option<ModelCredential>): Credential | null =>
  Option.match(c, {
    onNone: () => null,
    onSome: (c) =>
      c.kind === "apiKey"
        ? { kind: "apiKey", key: c.key }
        : { kind: "chatgpt", accessToken: c.accessToken, accountId: c.accountId },
  });

type ModelCredential = Option.Option.Value<
  Effect.Success<ReturnType<ModelCredentials["Service"]["credential"]>>
>;

/** The credential the workspace of installation `id` keeps for `provider`, its login renewed. */
export const workspaceCredential = (id: number, provider: Provider) =>
  Effect.gen(function* () {
    const credentials = yield* ModelCredentials;
    return forProxy(yield* credentials.credential(Scope.installation(id), provider));
  });

/**
 * The one writer of a workspace's login renewals: whatever reaches it from every isolate reaches
 * the same one, a durable object per installation (`LoginRenewals.ts`). It renews the login itself
 * and answers what it found (`RenewalAnswer`).
 */
export class LoginWriter extends Context.Service<
  LoginWriter,
  { readonly renew: (scope: VaultScope) => Effect.Effect<RenewalAnswer, unknown> }
>()("@mergeloop/server/LoginWriter") {}

/**
 * The writer's own model credentials, over the vault: its renewals one at a time, in the one
 * instance that writes a workspace's login (`writerOver`).
 */
export const writerCredentials: Layer.Layer<
  ModelCredentials,
  never,
  Vault | HttpClient.HttpClient
> = ModelCredentials.layer.pipe(
  Layer.provide(Layer.mergeAll(ModelProviders.layer, Renewals.memory)),
);

/** A digest of the stored login's refresh token, as the vault holds it now: none, or unreadable. */
const refreshDigestOf = (vault: Vault["Service"], scope: VaultScope) =>
  Effect.flatMap(Effect.option(vault.get(scope, CHATGPT_LOGIN)), (row) => {
    if (Option.isNone(row) || Option.isNone(row.value)) return Effect.succeed(undefined);
    let refresh: unknown;
    try {
      refresh = (JSON.parse(Redacted.value(row.value.value.value)) as { refresh_token?: unknown })
        .refresh_token;
    } catch {
      return Effect.succeed(undefined);
    }
    return typeof refresh === "string" ? digestOf(refresh) : Effect.succeed(undefined);
  });

/** SHA-256 of `text`, in hex: what the writer keeps of a refused token, never the token. */
const digestOf = (text: string) =>
  Effect.promise(async () => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
  });

/**
 * Whether the writer's answer is the provider's refusal of the login's refresh token: the one
 * answer no later call can change (`RefreshRefused`, by `REFRESH_REFUSALS`). Every other failure,
 * the cooldown's "not yet" included, is this call's alone.
 */
const refusal = (a: RenewalAnswer): a is Extract<RenewalAnswer, { _tag: "Refused" }> =>
  a._tag === "Refused";

/**
 * The one writer of installation `installationId`'s login, over its own credentials and the vault:
 * its login read again, and renewed if still due.
 *
 * - One piece of work at a time, which every caller awaits: the first call starts it as the
 *   object's own (`hold`: the object's `waitUntil`), so it runs to its end, the vault's write
 *   included, whatever becomes of its callers; a call while it runs awaits the same work, and the
 *   provider is asked once for all of them.
 * - A login whose refresh token the provider refused (`RefreshRefused`) is answered that refusal
 *   again, the provider not asked, while the stored login holds that same token, known by its
 *   digest; signed in again, the new login is renewed. Nothing else is kept.
 *
 * The refusal is kept in memory: an object evicted forgets it, and asks the provider once more
 * with a refresh token it already refused, which refuses it again. Kept in storage, it would add a
 * write that can fail to the path that answers every waiting caller.
 */
export const writerOver = <R>(
  installationId: number,
  credentials: Context.Context<ModelCredentials | Vault>,
  hold: (work: Effect.Effect<void>) => Effect.Effect<void, never, R>,
) => {
  const scope = Scope.installation(installationId);
  const vault = Context.get(credentials, Vault);
  let refused:
    | {
        readonly digest: string;
        readonly answer: Extract<RenewalAnswer, { _tag: "Refused" }>;
      }
    | undefined;
  let running: Deferred.Deferred<RenewalAnswer> | undefined;
  const work = Effect.gen(function* () {
    const digest = yield* refreshDigestOf(vault, scope);
    if (refused !== undefined && digest === refused.digest) return refused.answer;
    const login = Effect.gen(function* () {
      return yield* (yield* ModelCredentials).renewedLogin(scope);
    });
    const answer = answerOf(yield* Effect.exit(Effect.provide(login, credentials)));
    if (refusal(answer) && digest !== undefined) refused = { digest, answer };
    return answer;
  });
  return (asked: number): Effect.Effect<RenewalAnswer, never, R> =>
    Effect.suspend(() => {
      if (asked !== installationId)
        return Effect.succeed<RenewalAnswer>({
          _tag: "Failed",
          kind: "read",
          message: "another installation's login was asked of this writer",
        });
      const had = running;
      if (had !== undefined) return Deferred.await(had);
      const done = Deferred.makeUnsafe<RenewalAnswer>();
      running = done;
      return Effect.andThen(
        hold(
          Effect.flatMap(Effect.exit(work), (exit) =>
            Effect.sync(() => {
              running = undefined;
              Deferred.doneUnsafe(
                done,
                Exit.isSuccess(exit)
                  ? exit
                  : Exit.succeed<RenewalAnswer>({
                      _tag: "Failed",
                      kind: "read",
                      message: "the workspace's ChatGPT login could not be renewed",
                    }),
              );
            }),
          ),
        ),
        Deferred.await(done),
      );
    });
};

/**
 * The model credentials a model call is given, over the vault: a usable login read as it is, and
 * one due for renewal renewed by the one writer (`LoginWriter`), never here. Callers in this
 * isolate wait on its one ask; none spends a refresh token itself.
 */
export const modelCredentials: Layer.Layer<
  ModelCredentials,
  never,
  Vault | HttpClient.HttpClient | LoginWriter
> = ModelCredentials.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ModelProviders.layer,
      Layer.unwrap(
        Effect.gen(function* () {
          return Renewals.remote((yield* LoginWriter).renew);
        }),
      ),
    ),
  ),
);
