// The App and its installation tokens: `App` and the token half of `Installation` in
// `crates/github/src/app.rs`. The client knows tokens only through `Tokens`, so where they are
// kept is a layer's choice: in memory here; a Durable Object's storage later.
import type { RepoName } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";
import { type GitHubError, GitHubFailed, GitHubNotFound } from "../errors.ts";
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
    /** Mints a token of installation `installationId`, limited to `scope` if given. */
    readonly mint: (
      installationId: number,
      scope?: Scope,
    ) => Effect.Effect<MintedToken, GitHubError>;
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
        const mint = (installationId: number, scope?: Scope) => {
          const path = `/app/installations/${installationId}/access_tokens`;
          const body = scope === undefined ? undefined : { ...scope };
          return sendText(
            client,
            scope === undefined ? "create an access token" : "create a scoped token",
            Effect.map(jwt, (t) => githubRequest("POST", path, t, body as J.Json)),
          ).pipe(
            Effect.map(jsonOf),
            Effect.flatMap(({ status, body }): Effect.Effect<MintedToken, GitHubError> => {
              if (status === 404) {
                return Effect.fail(new GitHubNotFound({ what: `installation ${installationId}` }));
              }
              const minted = J.str(J.at(body, "token"));
              if (!isSuccess(status) || minted === undefined) {
                // The body of a refusal holds no token; the status says enough.
                return Effect.fail(
                  new GitHubFailed({
                    reason: `POST ${path}: ${status} ${J.show(J.at(body, "message"))}`,
                  }),
                );
              }
              return Effect.succeed({
                token: token(minted),
                expiresAt: J.str(J.at(body, "expires_at")) ?? "",
              });
            }),
          );
        };
        return App.of({ appId: options.appId, jwt, mint });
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

/** Revokes an installation token: the token itself is the credential. */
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
  }
>()("@mergeloop/github/Tokens") {
  /**
   * Mints through `App` and keeps the token in memory, minting again 5 minutes before it
   * expires. GitHub's tokens live an hour: counted from when it answered, as the Rust does.
   * Concurrent callers wait for one mint.
   */
  static layerMemory(installationId: number): Layer.Layer<Tokens, never, App> {
    return Layer.effect(
      Tokens,
      Effect.gen(function* () {
        const app = yield* App;
        const lock = yield* Semaphore.make(1);
        let cached: { readonly token: Token; readonly expiresAt: number } | undefined;
        const current = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (cached !== undefined && cached.expiresAt > now + 300_000) return cached.token;
          const minted = yield* app.mint(installationId);
          cached = { token: minted.token, expiresAt: (yield* Clock.currentTimeMillis) + 3_600_000 };
          return minted.token;
        });
        return Tokens.of({ installationId, token: lock.withPermits(1)(current) });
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
      }),
    );
  }
}
