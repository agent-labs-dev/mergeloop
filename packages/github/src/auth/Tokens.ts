// The App and its installation tokens: `App` and the token half of `Installation` in
// `crates/github/src/app.rs`. The client knows tokens only through `Tokens`, so where they are
// kept is a layer's choice: in memory here; a Durable Object's storage later.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { type GitHubError, GitHubFailed, GitHubNotFound } from "../errors.ts";
import { githubRequest, isSuccess, jsonOf, type SendOptions, sendText } from "../http/transport.ts";
import { utcMillis } from "../reads/checks.ts";
import * as J from "../wire/json.ts";
import { sharedFlight } from "./flight.ts";
import { importPrivateKey, signJwt } from "./jwt.ts";

/** A token, which prints as `<redacted>` wherever it is logged or inspected. */
export type Token = Redacted.Redacted<string>;

const token = (value: string): Token => Redacted.make(value, { label: "github-token" });

/**
 * A token GitHub minted, when it stops taking it, as GitHub's RFC 3339 text, and what GitHub says
 * it granted.
 */
export interface MintedToken {
  readonly token: Token;
  readonly expiresAt: string;
  /** `expiresAt` read strictly as GitHub's timestamp, in ms; none where it is not one. */
  readonly expiresAtMs: number | undefined;
  readonly granted: Granted;
}

/**
 * What a mint's answer says the token was granted, each as GitHub gave it: `undefined` where the
 * answer has none, or none of the shape GitHub documents.
 */
export interface Granted {
  /** `all` or `selected`. */
  readonly repositorySelection: string | undefined;
  /** The ids of `repositories`. */
  readonly repositoryIds: ReadonlyArray<number> | undefined;
  /** Each permission and its level, as `contents: "read"`. */
  readonly permissions: { readonly [permission: string]: string } | undefined;
}

/**
 * What a token is limited to, sent as it is: repositories by their numeric ids, which a rename
 * does not change.
 */
export interface Scope {
  readonly repository_ids: ReadonlyArray<number>;
  readonly permissions: { readonly [permission: string]: "read" | "write" };
}

/** What `body`, a mint's answer, says the token was granted. */
const grantedOf = (body: J.Json): Granted => {
  const repos = J.arr(J.at(body, "repositories"));
  const ids = repos?.map((r) => J.at(r, "id"));
  const perms = J.obj(J.at(body, "permissions"));
  return {
    repositorySelection: J.str(J.at(body, "repository_selection")),
    repositoryIds:
      ids?.every((id): id is number => Number.isSafeInteger(id)) === true ? ids : undefined,
    permissions:
      perms !== undefined && Object.values(perms).every((v) => typeof v === "string")
        ? (perms as { readonly [permission: string]: string })
        : undefined,
  };
};

/** The GitHub App itself, signing as itself with its JWT. */
export class App extends Context.Service<
  App,
  {
    readonly appId: number;
    /** A fresh JWT, valid 9 minutes. */
    readonly jwt: Effect.Effect<Token>;
    /**
     * Mints a token of installation `installationId`, limited to `scope` if given. 404 is the
     * installation not found. Without a scope, retried: a repeat only mints another of the
     * installation's tokens. With one, one request, never repeated nor redirected, so a refusal,
     * as a 404 or a rate limit, is this request's answer that nothing was minted; a redirect is a
     * failure. A scoped token minted with no expiry read strictly is revoked, best effort, and
     * the mint fails.
     */
    readonly mint: (
      installationId: number,
      scope?: Scope,
    ) => Effect.Effect<MintedToken, GitHubError>;
    /** A GET signed as the App, for what only the App reads: `get_as_app`. Needs a 2xx. */
    readonly get: (path: string) => Effect.Effect<J.Json, GitHubError>;
    /**
     * The login GitHub gives what the App writes, as reviews' authors: `<slug>[bot]`. Read once
     * from `GET /app`, one request, then kept for the layer's life; a failed read is not kept.
     */
    readonly botLogin: Effect.Effect<string, GitHubError>;
  }
>()("@mergeloop/github/App") {
  /** The App of this id and private key, a PKCS#1 or PKCS#8 PEM. */
  static layer(options: {
    readonly appId: number;
    readonly privateKey: Redacted.Redacted<string>;
  }): Layer.Layer<App, GitHubFailed, HttpClient.HttpClient> {
    return Layer.effect(
      App,
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const key = yield* Effect.tryPromise({
          try: () => importPrivateKey(Redacted.value(options.privateKey)),
          catch: (e) =>
            new GitHubFailed({
              reason: `GitHub App private key: ${e instanceof Error ? e.message : "unreadable"}`,
            }),
        });
        const jwt = Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.map(
            Effect.promise(() => signJwt(key, options.appId, Math.floor(now / 1000))),
            token,
          ),
        );
        const signed = (
          method: "GET" | "POST",
          path: string,
          body?: J.Json,
          options?: SendOptions,
        ) =>
          Effect.flatMap(
            sendText(
              client,
              `${method} ${path}`,
              Effect.map(jwt, (t) => githubRequest(method, path, t, body)),
              options,
            ),
            (sent) => jsonOf(`${method} ${path}`, sent),
          );
        const mint = (installationId: number, scope?: Scope) => {
          const path = `/app/installations/${installationId}/access_tokens`;
          const body = scope === undefined ? undefined : { ...scope };
          return Effect.flatMap(
            signed("POST", path, body as J.Json, {
              retries: scope === undefined,
              redirects: scope === undefined,
            }),
            ({ status, body }): Effect.Effect<MintedToken, GitHubError> => {
              if (status === 404) {
                return Effect.fail(new GitHubNotFound({ what: `installation ${installationId}` }));
              }
              const minted = J.str(J.at(body, "token"));
              const expiresAt = J.str(J.at(body, "expires_at"));
              const strict = expiresAt === undefined ? undefined : utcMillis(expiresAt);
              const expiresAtMs = strict === undefined ? undefined : Date.parse(strict);
              if (!isSuccess(status) || minted === undefined) {
                // The body of a refusal holds no token; the status says enough.
                return Effect.fail(
                  new GitHubFailed({
                    reason: `POST ${path}: ${status} ${J.show(J.at(body, "message"))}`,
                  }),
                );
              }
              // A scoped token's expiry is what its holder is told: the Rust requires it. One
              // minted without it is not kept, so it is revoked.
              if (scope !== undefined && expiresAtMs === undefined) {
                return Effect.andThen(
                  Effect.catchCause(
                    Effect.provideService(
                      revokeToken(token(minted)),
                      HttpClient.HttpClient,
                      client,
                    ),
                    () => Effect.void,
                  ),
                  Effect.fail(
                    new GitHubFailed({
                      reason: `POST ${path}: the token has no \`expires_at\` of GitHub's form`,
                    }),
                  ),
                );
              }
              return Effect.succeed({
                token: token(minted),
                expiresAt: expiresAt ?? "",
                expiresAtMs,
                granted: grantedOf(body),
              });
            },
          );
        };
        const get = (path: string) =>
          !path.startsWith("/")
            ? Effect.fail(
                new GitHubFailed({ reason: `GET ${path}: a path from the root, as /app` }),
              )
            : Effect.flatMap(signed("GET", path), (res) =>
                isSuccess(res.status)
                  ? Effect.succeed(res.body)
                  : Effect.fail(
                      res.status === 404
                        ? new GitHubNotFound({ what: `GET ${path}` })
                        : new GitHubFailed({
                            reason: `GET ${path}: ${res.status} ${J.show(res.body)}`,
                          }),
                    ),
              );
        let bot: string | undefined;
        const botLogin = sharedFlight(
          Effect.sync(() => bot),
          Effect.flatMap(get("/app"), (app) => {
            const slug = J.str(J.at(app, "slug"));
            // An App always has a slug: none, or an empty one, is no answer to keep.
            if (slug === undefined || slug === "") {
              return Effect.fail(new GitHubFailed({ reason: "GET /app: no `slug`" }));
            }
            bot = `${slug}[bot]`;
            return Effect.succeed(bot);
          }),
        );
        return App.of({ appId: options.appId, jwt, mint, get, botLogin });
      }),
    );
  }
}

/**
 * A token of `installationId` for the repository `repoId` alone, with `permissions` alone:
 * `scoped_token`, which the Rust's read, push and PR-read tokens call. GitHub ends its life after
 * an hour.
 */
export const scopedToken = (
  installationId: number,
  repoId: number,
  permissions: Scope["permissions"],
): Effect.Effect<MintedToken, GitHubError, App> =>
  App.use((app) => app.mint(installationId, { repository_ids: [repoId], permissions }));

/**
 * Revokes an installation token: the token itself is the credential. Retried unless `retries` is
 * false: a repeat is a no-op. A redirect is not followed: only the answer to this request says the
 * token is revoked.
 * A 401 succeeds: GitHub no longer takes the token, revoked before or expired, which is what
 * revoking it is for. Differs from the Rust on purpose, which fails it.
 */
export const revokeToken = (
  revoked: Token,
  options: { readonly retries?: boolean } = {},
): Effect.Effect<void, GitHubError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const sent = yield* sendText(
      client,
      "revoke a token",
      Effect.succeed(githubRequest("DELETE", "/installation/token", revoked)),
      { retries: options.retries ?? true, redirects: false },
    );
    if (!isSuccess(sent.status) && sent.status !== 401) {
      // The status alone: the answer's body is not carried into the reason.
      return yield* new GitHubFailed({ reason: `revoke a token: ${sent.status}` });
    }
  });

/** What `Tokens` gives: a token of one installation. */
export interface TokensShape {
  readonly installationId: number;
  /** A token of the installation that GitHub takes for at least 5 more minutes. */
  readonly token: Effect.Effect<Token, GitHubError>;
  /**
   * Forgets `token`, which GitHub refused (401), if it is still the one kept: the next `token`
   * mints anew. A token already replaced is left alone.
   */
  readonly invalidate: (token: Token) => Effect.Effect<void>;
}

/** How long before a kept token expires it is minted anew: 5 minutes. */
export const RENEW_BEFORE = 300_000;

/**
 * How long an installation GitHub says does not exist (a mint's 404) is taken at its word: a
 * minute, then it is asked again. Long enough that a caller repeating a call on one costs the App
 * one request a minute; short enough that an installation GitHub had not finished creating when
 * first asked (its webhook can come first) works a minute later. Never for ever: a 404 is GitHub's
 * answer at one moment, not a fact.
 */
export const GONE_FOR = 60_000;

/**
 * Installation `installationId`'s tokens, minted through `app` and kept in memory, minted again
 * `RENEW_BEFORE` it expires. GitHub's tokens live an hour: counted from when it answered, as the
 * Rust does. A 404 is remembered `GONE_FOR`.
 *
 * Callers that ask while a mint is under way wait for it, and share its token, or its failure
 * as GitHub answered it. The mint is charged to the caller that started it, whose
 * `RequestCount` its requests count in; waiters pay nothing for it. A mint that ends for its
 * own caller's sake, its budget spent or the caller interrupted, says nothing of GitHub: its
 * waiters start again, and one of them mints, charged to itself.
 */
export const memoryTokens = (app: App["Service"], installationId: number): TokensShape => {
  let cached: { readonly token: Token; readonly expiresAt: number } | undefined;
  let goneUntil = Number.NEGATIVE_INFINITY;
  const fresh = Effect.map(Clock.currentTimeMillis, (now) =>
    cached !== undefined && cached.expiresAt > now + RENEW_BEFORE ? cached.token : undefined,
  );
  const current = sharedFlight(
    fresh,
    app.mint(installationId).pipe(
      Effect.tap((m) =>
        Effect.map(Clock.currentTimeMillis, (at) => {
          cached = { token: m.token, expiresAt: at + 3_600_000 };
        }),
      ),
      Effect.tapError((e) =>
        e._tag === "GitHubNotFound"
          ? Effect.map(Clock.currentTimeMillis, (at) => {
              goneUntil = at + GONE_FOR;
            })
          : Effect.void,
      ),
      Effect.map((m) => m.token),
    ),
  );
  const token = Effect.flatMap(Clock.currentTimeMillis, (now) =>
    now < goneUntil
      ? Effect.fail(new GitHubNotFound({ what: `installation ${installationId}` }))
      : current,
  );
  const invalidate = (refused: Token) =>
    Effect.sync(() => {
      if (cached !== undefined && Redacted.value(cached.token) === Redacted.value(refused)) {
        cached = undefined;
      }
    });
  return { installationId, token, invalidate };
};

/** The token the client acts with: one installation's. */
export class Tokens extends Context.Service<Tokens, TokensShape>()("@mergeloop/github/Tokens") {
  /** `memoryTokens` of the `App` provided, for the layer's life. */
  static layerMemory(installationId: number): Layer.Layer<Tokens, never, App> {
    return Layer.effect(
      Tokens,
      Effect.map(App, (app) => Tokens.of(memoryTokens(app, installationId))),
    );
  }

  /** A token minted elsewhere, used as it is: for tests, and callers that hold one. */
  static layerFixed(installationId: number, value: Token | string): Layer.Layer<Tokens> {
    return Layer.succeed(
      Tokens,
      Tokens.of({
        installationId,
        token: Effect.succeed(typeof value === "string" ? token(value) : value),
        invalidate: () => Effect.void,
      }),
    );
  }
}

/** The installations whose tokens `InstallationTokens.memory` keeps at most: the oldest goes. */
export const TOKENS_CAP = 1_000;

/**
 * The App, and every installation's tokens, kept across requests: an isolate's. The App is made
 * once for its key, so what it learns that does not change (its bot's login) is asked once, and
 * its private key is imported once. A token is minted once an hour per installation, not once a
 * request. Each installation's are its own (`memoryTokens`), found by its id alone, so a request
 * is only ever given the installation it names. Kept for one App: another, as when the vault's
 * App is replaced or its key rotated, drops all of it at once. Past `cap` installations, the
 * least recently used goes.
 */
export class InstallationTokens extends Context.Service<
  InstallationTokens,
  {
    /**
     * The App `appKey` names, made by `make` the first time: a digest of its id and private key,
     * never the key itself.
     */
    readonly app: <E>(
      appKey: string,
      make: Effect.Effect<App["Service"], E>,
    ) => Effect.Effect<App["Service"], E>;
    /** Installation `id`'s tokens, minted through `app`, the App `appKey` names. */
    readonly of: (app: App["Service"], appKey: string, id: number) => Effect.Effect<TokensShape>;
  }
>()("@mergeloop/github/InstallationTokens") {
  /** In memory, at most `cap` installations: the value's, however often the layer is built. */
  static memory(cap: number = TOKENS_CAP): Layer.Layer<InstallationTokens> {
    let kept:
      | {
          readonly key: string;
          app: App["Service"] | undefined;
          readonly tokens: Map<number, TokensShape>;
        }
      | undefined;
    /** The App `appKey` names' entry: a new one, all else dropped, for another key. */
    const entry = (appKey: string) => {
      if (kept === undefined || kept.key !== appKey) {
        kept = { key: appKey, app: undefined, tokens: new Map() };
      }
      return kept;
    };
    return Layer.succeed(
      InstallationTokens,
      InstallationTokens.of({
        app: (appKey, make) =>
          Effect.suspend(() => {
            const known = entry(appKey).app;
            if (known !== undefined) return Effect.succeed(known);
            return Effect.tap(make, (made) =>
              Effect.sync(() => {
                const now = entry(appKey);
                now.app ??= made;
              }),
            );
          }),
        of: (app, appKey, id) =>
          Effect.sync(() => {
            const tokens = entry(appKey).tokens;
            const found = tokens.get(id);
            if (found !== undefined) {
              // Used again: the most recently used now.
              tokens.delete(id);
              tokens.set(id, found);
              return found;
            }
            if (tokens.size >= cap) {
              const oldest = tokens.keys().next();
              if (oldest.done !== true) tokens.delete(oldest.value);
            }
            const made = memoryTokens(app, id);
            tokens.set(id, made);
            return made;
          }),
      }),
    );
  }
}
