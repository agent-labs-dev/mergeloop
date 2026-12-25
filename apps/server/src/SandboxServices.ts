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
import { GITHUB_APP, Scope, Vault, type Scope as VaultScope } from "@mergeloop/vault";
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

/** What the writer answers when its renewal could not be launched or did not end. */
const notRenewed: RenewalAnswer = {
  _tag: "Failed",
  kind: "credentials",
  message: "OpenAI's sign-in could not be reached to renew the workspace's ChatGPT login",
};

/**
 * The one writer of installation `installationId`'s login, over its own credentials: its login read
 * again under the writer's lock, and renewed if still due (`ModelCredentials.renewedLogin`, which
 * also keeps a refused refresh token, by its digest, and the back-off after a failure).
 *
 * One piece of work at a time, which every caller awaits: the first call starts it as the object's
 * own (`hold`: the object's `waitUntil`), so it runs to its end, the vault's write included,
 * whatever becomes of its callers; a call while it runs awaits the same work, and the provider is
 * asked once for all of them. Marking the work as running and handing it over are one step no
 * caller can cut: a hand-over that fails clears the mark and answers every waiter.
 */
export const writerOver = <R>(
  installationId: number,
  credentials: Context.Context<ModelCredentials | Vault>,
  hold: (work: Effect.Effect<void>) => Effect.Effect<void, never, R>,
) => {
  const scope = Scope.installation(installationId);
  let running: Deferred.Deferred<RenewalAnswer> | undefined;
  const work = Effect.map(
    Effect.exit(
      Effect.provide(
        Effect.gen(function* () {
          return yield* (yield* ModelCredentials).renewedLogin(scope);
        }),
        credentials,
      ),
    ),
    answerOf,
  );
  /** `done` answered `answer`, and the next call free to start its own. */
  const settle = (done: Deferred.Deferred<RenewalAnswer>, answer: RenewalAnswer) =>
    Effect.sync(() => {
      if (running === done) running = undefined;
      Deferred.doneUnsafe(done, Exit.succeed(answer));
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
      const launch = Effect.uninterruptible(
        Effect.suspend(() => {
          running = done;
          return hold(
            Effect.flatMap(Effect.exit(work), (exit) =>
              settle(done, Exit.isSuccess(exit) ? exit.value : notRenewed),
            ),
          );
        }).pipe(Effect.catchCause(() => settle(done, notRenewed))),
      );
      return Effect.andThen(launch, Deferred.await(done));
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
