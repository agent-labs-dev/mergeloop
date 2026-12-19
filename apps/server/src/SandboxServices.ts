// What the Sandbox Worker's runners and model proxy read the vault for: the App's mint, as the vault
// keeps the App now, and each workspace's model credential.
import { App, GitHubFailed, InstallationTokens, User } from "@mergeloop/github";
import { appKeyOf, ModelCredentials, ModelProviders, Renewals } from "@mergeloop/handlers";
import type { Credential, Provider } from "@mergeloop/proxy";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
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
  }).pipe(
    // The proxy answers it as its own 401 and says nothing of it: logged here, by its tag alone,
    // never its text.
    Effect.tapError((e) =>
      Effect.logWarning("a workspace's model credential could not be given").pipe(
        Effect.annotateLogs({ installationId: id, provider, failure: e._tag }),
      ),
    ),
  );

/**
 * The model credentials over the vault, as the Sandbox's model proxy reads them: a ChatGPT login is
 * never renewed here (`Renewals.never`), used while its access token is valid, so no isolate spends
 * its refresh token. Renewing it takes one writer across every isolate, which is not here yet.
 */
export const modelCredentials: Layer.Layer<ModelCredentials, never, Vault | HttpClient.HttpClient> =
  ModelCredentials.layer.pipe(Layer.provide(Layer.mergeAll(ModelProviders.layer, Renewals.never)));
