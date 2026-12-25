// Anthropic's and OpenAI's APIs, and OpenAI's device sign-in, as an `HttpClient` answers them:
// what `ModelProviders.layer` calls in the walk and in `providers.test.ts`. Each request is kept as
// sent. It is honest where the properties turn on it, and harsh where a provider may be:
//
// - A key it refuses is a 401 whose message echoes the key whole (`ECHOED_KEY`): OpenAI's echoes a
//   part of it today; a 5xx echoes the key too.
// - The sign-in answers 403 until the user enters the code (the Rust's comment: "what it answers
//   until the user has entered the code"), then the code and its verifier, the same each time it
//   is asked, until the code is exchanged. Assumed, not confirmed: OpenAI may answer otherwise
//   once it was exchanged; here it keeps answering it, so a handler that asks again exchanges a
//   spent code.
// - A code is exchanged once (RFC 6749 4.1.2): a second exchange is `invalid_grant`.
// - Assumed, not confirmed (no public documentation of this endpoint): a poll too soon is a 429
//   (`slowDown`), a sign-in the user denied a 400 `access_denied`.
// - A refresh token works once: a second use is `invalid_grant`, whose description echoes the
//   token. A renewal answers a new access token and refresh token, and no ID token.
// - `lost`: the provider acts (issues the code's tokens, say) and its answer never arrives.
// - `hang`: no answer at all, until the caller's timeout.
// - `slow`: answers after a second, as a provider that takes its time.
// - `cutAt`: the Worker stops at that call, before it is sent: nothing after it runs.
import * as Effect from "effect/Effect";
import {
  HttpClient,
  HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { jwt } from "./fixtures/providers/cases.ts";
import { ECHOED_KEY, REFUSED_KEY } from "./routes.ts";

export { ECHOED_KEY };

/** A request as it went out. */
export interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export type Mode = "up" | "down" | "limited" | "hang" | "lost" | "redirect" | "slow";

/** The sign-in's state at OpenAI: the user has yet to enter the code, has, or said no. */
export type SignIn = "pending" | "entered" | "denied" | "slowDown";

export const DEVICE_ID = "dev_PLANTED0fake0device0id0u3";
export const AUTH_CODE = "ac_PLANTED0fake0auth0code0v5";
export const VERIFIER = "cv_PLANTED0fake0verifier0w6";
export const ACCESS_EXP = 1_900_000_000;
const AUTH = "https://api.openai.com/auth";

/** The tokens the fake issues for its `n`th exchange: each set its own. */
export const tokensOf = (n: number) => ({
  access_token: jwt({
    exp: ACCESS_EXP,
    [AUTH]: { chatgpt_account_id: "acct_fake" },
    n,
    mark: `PLANTED0access${n}`,
  }),
  refresh_token: `rt_PLANTED0fake0refresh${n}`,
  id_token: jwt({ email: "ada@example.com", [AUTH]: { chatgpt_account_id: "acct_fake" } }),
});

const bodyOf = (request: HttpClientRequest.HttpClientRequest): string => {
  const b = request.body;
  if (b._tag === "Uint8Array") return new TextDecoder().decode(b.body);
  if (b._tag === "Empty") return "";
  throw new Error(`a body of ${b._tag}`);
};

export class FakeProviders {
  readonly sent: Array<Sent> = [];
  /** Each host's mode: `api.anthropic.com`, `api.openai.com`, `auth.openai.com`. */
  modes: Record<string, Mode> = {};
  /** The token endpoint's mode alone, past the code's. */
  exchange: Mode = "up";
  signIn: SignIn = "pending";
  /** The interval its sign-in asks for, as OpenAI writes it: a string. */
  interval = "5";
  /** The codes exchanged, and the token sets issued. */
  readonly exchanged = new Set<string>();
  issued = 0;
  /** The refresh tokens that still work: each issued one, until it is used. */
  readonly refreshable = new Set<string>();
  /** The renewals made, and when the access tokens they issue expire, in Unix seconds. */
  renewed = 0;
  renewedExp = ACCESS_EXP;
  /** Whether a renewal sends a new refresh token; without one, the used one keeps working. */
  renewsRefresh = true;
  /** Whether a renewal's access token names the account, and when it was issued. */
  renewsAccount = true;
  renewsIat = true;
  /** The call, counted from 0, at which the Worker stops before sending it. */
  cutAt: number | undefined = undefined;
  /** What happens at the provider, as another request's, before it answers `s`. */
  beforeAnswer: ((s: Sent) => Effect.Effect<void>) | undefined = undefined;

  constructor(
    init: Partial<Pick<FakeProviders, "modes" | "exchange" | "signIn" | "interval">> = {},
  ) {
    Object.assign(this, init);
  }

  /** What a request is answered, `undefined` for none: `lost` acted and lost it. */
  private answer(s: Sent): { status: number; body: string; headers?: Record<string, string> } {
    const url = new URL(s.url);
    const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
    const route = `${s.method} ${url.host}${url.pathname}`;
    const isToken = route === "POST auth.openai.com/oauth/token";
    const mode = isToken ? this.exchange : (this.modes[url.host] ?? "up");
    if (mode === "redirect") {
      return {
        status: 302,
        body: "",
        headers: { location: `https://elsewhere.example${url.pathname}` },
      };
    }
    const key =
      s.headers["x-api-key"] ??
      (s.headers.authorization?.startsWith("Bearer ")
        ? s.headers.authorization.slice(7)
        : undefined);
    if (mode === "down") return json(500, { error: { message: `overloaded, key ${key ?? ""}` } });
    if (mode === "limited") return json(429, { error: { message: "rate limited" } });
    switch (route) {
      case "GET api.anthropic.com/v1/models":
      case "GET api.openai.com/v1/models":
        if (key === REFUSED_KEY) {
          return json(401, {
            error: { type: "authentication_error", message: "invalid x-api-key" },
          });
        }
        if (key === ECHOED_KEY) {
          // The key as given, in another case, URL-encoded and base64'd, its type and code too.
          const echoes = [key, key.toUpperCase(), encodeURIComponent(key), btoa(key)].join(" ");
          return json(401, {
            error: { message: `Incorrect API key provided: ${echoes}.`, type: key, code: key },
          });
        }
        return json(200, { data: [{ id: "m" }] });
      case "POST auth.openai.com/api/accounts/deviceauth/usercode":
        return json(200, {
          device_auth_id: DEVICE_ID,
          user_code: "WXYZ-9876",
          interval: this.interval,
        });
      case "POST auth.openai.com/api/accounts/deviceauth/token":
        if (this.signIn === "pending") return json(403, {});
        if (this.signIn === "slowDown") return json(429, {});
        if (this.signIn === "denied") return json(400, { error: "access_denied" });
        return json(200, {
          authorization_code: AUTH_CODE,
          code_challenge: "c",
          code_verifier: VERIFIER,
        });
      case "POST auth.openai.com/oauth/token": {
        const form = new URLSearchParams(s.body);
        if (form.get("grant_type") === "refresh_token") {
          const used = form.get("refresh_token") ?? "";
          if (!this.refreshable.delete(used)) {
            return json(400, {
              error: "invalid_grant",
              error_description: `the refresh token ${used} was used`,
            });
          }
          this.renewed++;
          const access_token = jwt({
            ...(this.renewsIat ? { iat: Math.floor(Date.now() / 1000) } : {}),
            exp: this.renewedExp,
            ...(this.renewsAccount ? { [AUTH]: { chatgpt_account_id: "acct_fake" } } : {}),
            mark: `PLANTED0renewed${this.renewed}`,
          });
          if (!this.renewsRefresh) {
            this.refreshable.add(used);
            return json(200, { access_token });
          }
          const next = `rt_PLANTED0fake0renewed${this.renewed}`;
          this.refreshable.add(next);
          return json(200, { access_token, refresh_token: next });
        }
        const code = form.get("code") ?? "";
        if (code !== AUTH_CODE || this.exchanged.has(code)) {
          return json(400, {
            error: "invalid_grant",
            error_description: `the code ${code} was used`,
          });
        }
        this.exchanged.add(code);
        this.issued++;
        const tokens = tokensOf(this.issued);
        this.refreshable.add(tokens.refresh_token);
        return json(200, tokens);
      }
      default:
        return json(404, {});
    }
  }

  readonly client: HttpClient.HttpClient = HttpClient.make((request) => {
    const self = this;
    return Effect.gen(function* () {
      const body = bodyOf(request);
      // The length is the body's, as `fetch` would send it: kept apart, as the Rust's record does.
      const { "content-length": length, ...headers } = request.headers;
      if (length !== undefined && Number(length) !== new TextEncoder().encode(body).length) {
        return yield* Effect.die(new Error(`a length of ${length} for another body`));
      }
      const s: Sent = {
        method: request.method,
        url: request.url,
        headers: {
          ...headers,
          ...(request.body._tag === "Uint8Array" && request.body.contentType !== undefined
            ? { "content-type": request.body.contentType }
            : {}),
        },
        body,
      };
      const at = self.sent.length;
      if (self.cutAt === at) return yield* Effect.die(new Error("the Worker stopped"));
      self.sent.push(s);
      const host = new URL(s.url).host;
      const isToken = new URL(s.url).pathname === "/oauth/token";
      const mode = isToken ? self.exchange : (self.modes[host] ?? "up");
      if (mode === "hang") return yield* Effect.never;
      if (mode === "slow") yield* Effect.sleep("1 second");
      if (self.beforeAnswer !== undefined) yield* self.beforeAnswer(s);
      const a = self.answer(s);
      if (mode === "lost") {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, description: "lost" }),
        });
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(a.status === 204 ? null : a.body, {
          status: a.status,
          headers: { "content-type": "application/json", ...a.headers },
        }),
      );
    });
  });
}
