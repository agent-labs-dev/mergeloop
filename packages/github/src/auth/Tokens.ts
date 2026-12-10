// The App and its installation tokens: `App` and the token half of `Installation` in
// `crates/github/src/app.rs`. The client knows tokens only through `Tokens`, so where they are
// kept is a layer's choice: in memory here; a Durable Object's storage later.
import type { RepoName } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { type GitHubError, GitHubFailed, GitHubNotFound, isBudgetExceeded } from "../errors.ts";
import { githubRequest, isSuccess, jsonOf, sendText } from "../http/transport.ts";
import * as J from "../wire/json.ts";
import { importPrivateKey, signJwt } from "./jwt.ts";

/** A token, which prints as `<redacted>` wherever it is logged or inspected. */
export type Token = Redacted.Redacted<string>;

const token = (value: string): Token => Redacted.make(value, { label: "github-token" });

/** A token GitHub minted, and when it stops taking it, as GitHub's RFC 3339 text. */
export interface MintedToken {
  readonly token: Token;
  readonly expiresAt: string;
}

/** What a token is limited to: `ScopedToken`'s request in the Rust. */
export interface Scope {
  readonly repositories: ReadonlyArray<string>;
  readonly permissions: { readonly [permission: string]: "read" | "write" };
}

/** The GitHub App itself, signing as itself with its JWT. */
export class App extends Context.Service<
  App,
  {
    readonly appId: number;
    /** A fresh JWT, valid 9 minutes. */
    readonly jwt: Effect.Effect<Token>;
    /**
     * Mints a token of installation `installationId`, limited to `scope` if given. Retried: a
     * repeat only mints another token. 404 is the installation not found.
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
        const signed = (method: "GET" | "POST", path: string, body?: J.Json) =>
          Effect.flatMap(
            sendText(
              client,
              `${method} ${path}`,
              Effect.map(jwt, (t) => githubRequest(method, path, t, body)),
            ),
            (sent) => jsonOf(`${method} ${path}`, sent),
          );
        const mint = (installationId: number, scope?: Scope) => {
          const path = `/app/installations/${installationId}/access_tokens`;
          const body = scope === undefined ? undefined : { ...scope };
          return Effect.flatMap(
            signed("POST", path, body as J.Json),
            ({ status, body }): Effect.Effect<MintedToken, GitHubError> => {
              if (status === 404) {
                return Effect.fail(new GitHubNotFound({ what: `installation ${installationId}` }));
              }
              const minted = J.str(J.at(body, "token"));
              const expiresAt = J.str(J.at(body, "expires_at"));
              if (!isSuccess(status) || minted === undefined) {
                // The body of a refusal holds no token; the status says enough.
                return Effect.fail(
                  new GitHubFailed({
                    reason: `POST ${path}: ${status} ${J.show(J.at(body, "message"))}`,
                  }),
                );
              }
              // A scoped token's expiry is what its holder is told: the Rust requires it.
              if (scope !== undefined && expiresAt === undefined) {
                return Effect.fail(
                  new GitHubFailed({ reason: `POST ${path}: the token has no \`expires_at\`` }),
                );
              }
              return Effect.succeed({ token: token(minted), expiresAt: expiresAt ?? "" });
            },
          );
        };
        const get = (path: string) =>
          Effect.flatMap(signed("GET", path), (res) =>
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
        const botLogin = Effect.suspend(() =>
          bot !== undefined
            ? Effect.succeed(bot)
            : Effect.flatMap(get("/app"), (app) => {
                const slug = J.str(J.at(app, "slug"));
                if (slug === undefined) {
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
 * A token of `installationId` for `repo` alone, with `permissions` alone: `scoped_token`, which
 * the Rust's read, push and PR-read tokens call. GitHub ends its life after an hour.
 */
export const scopedToken = (
  installationId: number,
  repo: RepoName,
  permissions: Scope["permissions"],
): Effect.Effect<MintedToken, GitHubError, App> =>
  App.use((app) => app.mint(installationId, { repositories: [repo.name], permissions }));

/** Revokes an installation token: the token itself is the credential. Retried: a repeat is a no-op. */
export const revokeToken = (
  revoked: Token,
): Effect.Effect<void, GitHubError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const sent = yield* sendText(
      client,
      "revoke a token",
      Effect.succeed(githubRequest("DELETE", "/installation/token", revoked)),
    );
    if (!isSuccess(sent.status)) {
      return yield* new GitHubFailed({ reason: `revoke a token: ${sent.status} ${sent.body}` });
    }
  });

/** The token the client acts with: one installation's. */
export class Tokens extends Context.Service<
  Tokens,
  {
    readonly installationId: number;
    /** A token of the installation that GitHub takes for at least 5 more minutes. */
    readonly token: Effect.Effect<Token, GitHubError>;
    /**
     * Forgets `token`, which GitHub refused (401), if it is still the one kept: the next `token`
     * mints anew. A token already replaced is left alone.
     */
    readonly invalidate: (token: Token) => Effect.Effect<void>;
  }
>()("@mergeloop/github/Tokens") {
  /**
   * Mints through `App` and keeps the token in memory, minting again 5 minutes before it
   * expires. GitHub's tokens live an hour: counted from when it answered, as the Rust does.
   *
   * Callers that ask while a mint is under way wait for it, and share its token, or its failure
   * as GitHub answered it. The mint is charged to the caller that started it, whose
   * `RequestCount` its requests count in; waiters pay nothing for it. A mint that ends for its
   * own caller's sake, its budget spent or the caller interrupted, says nothing of GitHub: its
   * waiters start again, and one of them mints, charged to itself.
   */
  static layerMemory(installationId: number): Layer.Layer<Tokens, never, App> {
    return Layer.effect(
      Tokens,
      Effect.gen(function* () {
        const app = yield* App;
        type Outcome =
          | { readonly kind: "token"; readonly token: Token }
          | { readonly kind: "failed"; readonly error: GitHubError }
          | { readonly kind: "again" };
        let cached: { readonly token: Token; readonly expiresAt: number } | undefined;
        let minting: Deferred.Deferred<Outcome> | undefined;
        const mint = (shared: Deferred.Deferred<Outcome>) =>
          app.mint(installationId).pipe(
            Effect.tap((m) =>
              Effect.map(Clock.currentTimeMillis, (at) => {
                cached = { token: m.token, expiresAt: at + 3_600_000 };
              }),
            ),
            Effect.map((m) => m.token),
            Effect.onExit((exit) => {
              minting = undefined;
              const outcome: Outcome = Exit.isSuccess(exit)
                ? { kind: "token", token: exit.value }
                : Option.match(Exit.findErrorOption(exit), {
                    onNone: () => ({ kind: "again" }),
                    onSome: (error) =>
                      isBudgetExceeded(error) ? { kind: "again" } : { kind: "failed", error },
                  });
              return Deferred.succeed(shared, outcome);
            }),
          );
        const current: Effect.Effect<Token, GitHubError> = Effect.gen(function* () {
          for (;;) {
            const now = yield* Clock.currentTimeMillis;
            if (cached !== undefined && cached.expiresAt > now + 300_000) return cached.token;
            if (minting === undefined) {
              // Set before any yield, so a caller that comes next waits on it.
              const shared = Deferred.makeUnsafe<Outcome>();
              minting = shared;
              return yield* mint(shared);
            }
            const outcome = yield* Deferred.await(minting);
            if (outcome.kind === "token") return outcome.token;
            if (outcome.kind === "failed") return yield* outcome.error;
          }
        });
        const invalidate = (refused: Token) =>
          Effect.sync(() => {
            if (cached !== undefined && Redacted.value(cached.token) === Redacted.value(refused)) {
              cached = undefined;
            }
          });
        return Tokens.of({ installationId, token: current, invalidate });
      }),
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
