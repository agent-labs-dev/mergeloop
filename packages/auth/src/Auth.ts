// Every flow of `crates/web/src/auth.rs` and `oauth.rs`, from a request's parts to a `Reply`, and
// the `Caller` of a request. Each reads the clock once, at its start. Mounting them on routes is
// the router's.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import { bearerCaller, type Caller, resolveCaller, type SignedIn, signedIn } from "./caller.ts";
import { answer, consentPage } from "./consent.ts";
import { deps, type Services } from "./deps.ts";
import type { AuthError } from "./errors.ts";
import { type Headers, type Reply, refusalReply } from "./http.ts";
import * as OAuth from "./oauth.ts";
import { installed, manifestCallback, startManifest, unlock } from "./setup.ts";
import { login, loginCallback, logout } from "./signIn.ts";
import { type SessionView, session, sessionView } from "./views.ts";

export interface AuthShape {
  /** `GET /api/session`. */
  readonly session: (headers: Headers) => Effect.Effect<Reply>;
  /** The session's view, for the MCP tool that reads it. */
  readonly sessionView: (headers: Headers) => Effect.Effect<SessionView, AuthError>;
  /** `POST /api/setup/unlock`, with its JSON body. */
  readonly unlock: (body: unknown) => Effect.Effect<Reply>;
  /** `POST /api/setup/manifest`, with its JSON body. */
  readonly startManifest: (headers: Headers, body: unknown) => Effect.Effect<Reply>;
  /** `GET /setup/callback`. */
  readonly manifestCallback: (headers: Headers, query: URLSearchParams) => Effect.Effect<Reply>;
  /** `GET /setup/installed` and `/auth/installed`. */
  readonly installed: (query: URLSearchParams) => Effect.Effect<Reply>;
  /** `GET /auth/login`. */
  readonly login: (query: URLSearchParams) => Effect.Effect<Reply>;
  /** `GET /auth/callback`. */
  readonly loginCallback: (headers: Headers, query: URLSearchParams) => Effect.Effect<Reply>;
  /** `POST /auth/logout`. */
  readonly logout: (headers: Headers) => Effect.Effect<Reply>;
  /** `GET /.well-known/oauth-protected-resource/mcp`. */
  readonly oauthResource: Effect.Effect<Reply>;
  /** `GET /.well-known/oauth-authorization-server`. */
  readonly oauthServer: Effect.Effect<Reply>;
  /** `POST /oauth/register`, with its JSON body. */
  readonly register: (body: unknown) => Effect.Effect<Reply>;
  /** `GET /oauth/authorize`. */
  readonly authorize: (query: URLSearchParams) => Effect.Effect<Reply>;
  /** `POST /oauth/token`, with its form. */
  readonly token: (form: URLSearchParams) => Effect.Effect<Reply>;
  /** `GET /oauth/consent`. */
  readonly consent: (headers: Headers, query: URLSearchParams) => Effect.Effect<Reply>;
  /** `POST /oauth/consent`, with its form. */
  readonly answer: (headers: Headers, form: URLSearchParams) => Effect.Effect<Reply>;
  /** The request's caller: a signed-in user, or a GitHub token GitHub takes. */
  readonly caller: (headers: Headers) => Effect.Effect<Caller, AuthError>;
  /** The request's signed-in user: a GitHub token is refused. */
  readonly signedIn: (headers: Headers) => Effect.Effect<SignedIn, AuthError>;
  /** Who an MCP client's bearer token is; `None` when it should sign in again. */
  readonly bearerCaller: (
    bearer: Redacted.Redacted<string>,
  ) => Effect.Effect<Option.Option<Caller>, AuthError>;
}

/** A flow that may refuse, answered as the Rust answers its `ApiError`. */
const answered = <E extends AuthError>(f: (now: number) => Effect.Effect<Reply, E>) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    Effect.catch(f(now), (e: E) => Effect.succeed(refusalReply(e, now))),
  );

const at = <A, E>(f: (now: number) => Effect.Effect<A, E>) =>
  Effect.flatMap(Clock.currentTimeMillis, f);

export class Auth extends Context.Service<Auth, AuthShape>()("@mergeloop/auth/Auth") {
  static readonly layer: Layer.Layer<Auth, never, Services> = Layer.effect(
    Auth,
    Effect.map(deps, (d) =>
      Auth.of({
        session: (headers) => answered((now) => session(d, headers, now)),
        sessionView: (headers) => at((now) => sessionView(d, headers, now)),
        unlock: (body) => answered((now) => unlock(d, body, now)),
        startManifest: (headers, body) => answered((now) => startManifest(d, headers, body, now)),
        manifestCallback: (headers, query) => at((now) => manifestCallback(d, headers, query, now)),
        installed: (query) => answered(() => installed(query)),
        login: (query) => at((now) => login(d, query, now)),
        loginCallback: (headers, query) => at((now) => loginCallback(d, headers, query, now)),
        logout: (headers) => answered(() => logout(d, headers)),
        oauthResource: Effect.sync(() => OAuth.resource(d)),
        oauthServer: Effect.sync(() => OAuth.server(d)),
        register: (body) => at((now) => OAuth.register(body, now)),
        authorize: (query) => at((now) => OAuth.authorize(d, query, now)),
        token: (form) => at((now) => OAuth.token(d, form, now)),
        consent: (headers, query) => at((now) => consentPage(d, headers, query, now)),
        answer: (headers, form) => at((now) => answer(d, headers, form, now)),
        caller: (headers) => at((now) => resolveCaller(d, headers, now)),
        signedIn: (headers) => at((now) => signedIn(d, headers, now)),
        bearerCaller: (bearer) => at((now) => bearerCaller(d, bearer, now)),
      }),
    ),
  );
}
