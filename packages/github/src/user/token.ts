// A user's GitHub token, and trading for one at GitHub's site: `UserToken`, `exchange_code` and
// `refresh_user_token` in `crates/github/src/setup.rs`. The requests carry the App's client
// secret and the answers the user's tokens: no failure quotes either.
import * as Effect from "effect/Effect";
import { HttpBody, type HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import { isSuccess, sendText, USER_AGENT } from "../http/transport.ts";
import * as J from "../wire/json.ts";
import { GitHubRevoked } from "./errors.ts";
import { type AppCredentials, parseQuietly, WEB } from "./setup.ts";
import { withUserTimeout } from "./timeout.ts";

/**
 * A user's GitHub token. A session keeps it, sealed, to check the user's installations again.
 * Apps that expire user tokens give an 8-hour token and a 6-month refresh token; others give a
 * token that lasts until it is revoked.
 */
export interface UserToken {
  readonly accessToken: Redacted.Redacted<string>;
  /** Unix seconds, as the Rust keeps it. `None` for a token that does not expire. */
  readonly expiresAt: Option.Option<number>;
  readonly refreshToken: Option.Option<Redacted.Redacted<string>>;
}

/** Its JSON, as serde writes it: what a session seals. */
export interface UserTokenEncoded {
  readonly access_token: string;
  readonly expires_at: number | null;
  readonly refresh_token: string | null;
}

const secret = Schema.RedactedFromValue(Schema.String);

export const UserToken: Schema.Codec<UserToken, UserTokenEncoded> = Schema.Struct({
  accessToken: secret,
  expiresAt: Schema.OptionFromNullOr(Schema.Int).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  refreshToken: Schema.OptionFromNullOr(secret).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
}).pipe(
  Schema.encodeKeys({
    accessToken: "access_token",
    expiresAt: "expires_at",
    refreshToken: "refresh_token",
  }),
) as unknown as Schema.Codec<UserToken, UserTokenEncoded>;

/** Expired at `nowSecs`, or about to: a minute's margin covers the calls made with it. */
export const expired = (token: UserToken, nowSecs: number): boolean =>
  Option.match(token.expiresAt, { onNone: () => false, onSome: (at) => at - 60 <= nowSecs });

/**
 * The token of GitHub's answer, at `nowSecs`: `user_token`. A missing `access_token` fails;
 * `expires_in` and `refresh_token` are optional.
 */
export const userTokenOf = (res: J.Json, nowSecs: number): UserToken | GitHubFailed => {
  const access = J.str(J.at(res, "access_token"));
  if (access === undefined) return new GitHubFailed({ reason: "no access_token" });
  const expiresIn = J.at(res, "expires_in");
  // serde's `as_i64`: an integer, negative too.
  const secs =
    typeof expiresIn === "number" && Number.isSafeInteger(expiresIn) ? expiresIn : undefined;
  const refresh = J.str(J.at(res, "refresh_token"));
  return {
    accessToken: Redacted.make(access, { label: "github-user-token" }),
    expiresAt: secs === undefined ? Option.none() : Option.some(nowSecs + secs),
    refreshToken:
      refresh === undefined
        ? Option.none()
        : Option.some(Redacted.make(refresh, { label: "github-refresh-token" })),
  };
};

/**
 * POSTs the App's client id and secret with `params` to GitHub's token endpoint: its JSON. Sent
 * once: a code, or a refresh token, works once.
 */
const tokenRequest = (
  client: HttpClient.HttpClient,
  app: AppCredentials,
  params: ReadonlyArray<readonly [string, string]>,
): Effect.Effect<J.Json, GitHubError> =>
  Effect.gen(function* () {
    const what = "POST /login/oauth/access_token";
    const form = new URLSearchParams([
      ["client_id", app.clientId],
      ["client_secret", Redacted.value(app.clientSecret)],
      ...params.map(([k, v]): [string, string] => [k, v]),
    ]);
    const request = HttpClientRequest.post(`${WEB}/login/oauth/access_token`).pipe(
      HttpClientRequest.setHeaders({ accept: "application/json", "user-agent": USER_AGENT }),
      HttpClientRequest.setBody(
        HttpBody.text(form.toString(), "application/x-www-form-urlencoded"),
      ),
    );
    const sent = yield* sendText(client, what, Effect.succeed(request), { retries: false }).pipe(
      withUserTimeout(what),
    );
    // `error_for_status`: the status alone, never the body, which may hold a token.
    if (!isSuccess(sent.status)) {
      return yield* new GitHubFailed({ reason: `${what}: ${sent.status}` });
    }
    const json = parseQuietly(sent.body);
    if (J.obj(json) === undefined) {
      return yield* new GitHubFailed({ reason: `${what}: the answer is no JSON object` });
    }
    return json;
  });

/** GitHub's `error` and `error_description`, which hold no secret: OAuth's error codes. */
const oauthError = (res: J.Json): string | undefined => {
  const err = J.str(J.at(res, "error"));
  return err === undefined ? undefined : `${err}: ${J.str(J.at(res, "error_description")) ?? ""}`;
};

/** Trades the code from the OAuth callback, with the PKCE verifier, for the user's token. */
export const exchangeCode = (
  client: HttpClient.HttpClient,
  app: AppCredentials,
  code: string,
  redirectUri: string,
  verifier: string,
  nowSecs: number,
): Effect.Effect<UserToken, GitHubError> =>
  Effect.flatMap(
    tokenRequest(client, app, [
      ["code", code],
      ["redirect_uri", redirectUri],
      ["code_verifier", verifier],
    ]),
    (res) => {
      const err = oauthError(res);
      if (err !== undefined) {
        return Effect.fail(new GitHubFailed({ reason: `GitHub sign-in failed: ${err}` }));
      }
      const token = userTokenOf(res, nowSecs);
      return token instanceof GitHubFailed ? Effect.fail(token) : Effect.succeed(token);
    },
  );

/** A new user token for an expired one. `GitHubRevoked` when GitHub refuses the refresh token. */
export const refreshUserToken = (
  client: HttpClient.HttpClient,
  app: AppCredentials,
  refreshToken: Redacted.Redacted<string>,
  nowSecs: number,
): Effect.Effect<UserToken, GitHubError | GitHubRevoked> =>
  Effect.flatMap(
    tokenRequest(client, app, [
      ["grant_type", "refresh_token"],
      ["refresh_token", Redacted.value(refreshToken)],
    ]),
    (res): Effect.Effect<UserToken, GitHubError | GitHubRevoked> => {
      if (J.str(J.at(res, "error")) === "bad_refresh_token") {
        return Effect.fail(new GitHubRevoked());
      }
      const err = oauthError(res);
      if (err !== undefined) {
        return Effect.fail(
          new GitHubFailed({ reason: `GitHub refused to refresh the user's token: ${err}` }),
        );
      }
      const token = userTokenOf(res, nowSecs);
      return token instanceof GitHubFailed ? Effect.fail(token) : Effect.succeed(token);
    },
  );
