// OAuth for MCP clients, as the MCP spec's authorization asks: MergeLoop is the authorization
// server, and signs the user in with GitHub. The access token is a MergeLoop session, as the
// dashboard's is, so the user's GitHub token stays on the server. `resource`, `server`,
// `register`, `authorize` and `token` of `crates/web/src/oauth.rs`.
//
// Clients register themselves (RFC 7591) and redirect to a loopback address (RFC 8252) or an
// `https` site, which the consent page names. Every JSON object here is serde_json's `json!`, so
// its keys come out sorted.
import { Str } from "@mergeloop/core";
import { User } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { redeem } from "./codes.ts";
import { NAME_MAX } from "./constants.ts";
import { base64url, decodeBase64url, randomToken } from "./crypto.ts";
import type { Deps } from "./deps.ts";
import { AuthInternal } from "./errors.ts";
import {
  badForm,
  badJson,
  badQuery,
  fields,
  json,
  percentEncode,
  type Reply,
  redirect,
  refusalReply,
  text,
} from "./http.ts";
import type { McpClient } from "./mcpClient.ts";
import { hosted, redirectAllowed } from "./redirects.ts";
import { mcpLogin } from "./signIn.ts";

const sorted = (v: Parameters<typeof User.sortedJson>[0]) => User.sortedJson(v);

/** `GET /.well-known/oauth-protected-resource/mcp` (RFC 9728): who issues the MCP server's tokens. */
export const resource = (d: Deps): Reply =>
  json(
    200,
    sorted({
      resource: `${d.config.publicUrl}/mcp`,
      authorization_servers: [d.config.publicUrl],
      bearer_methods_supported: ["header"],
    }),
  );

/** `GET /.well-known/oauth-authorization-server` (RFC 8414). */
export const server = (d: Deps): Reply => {
  const url = d.config.publicUrl;
  return json(
    200,
    sorted({
      issuer: url,
      authorization_endpoint: `${url}/oauth/authorize`,
      token_endpoint: `${url}/oauth/token`,
      registration_endpoint: `${url}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    }),
  );
};

/** OAuth's error, as a 400 of JSON. */
const oauthError = (error: string, description: string): Reply =>
  json(400, sorted({ error, error_description: description }));

/**
 * A name the page can show: 1 to 100 characters, not blank, and none that is a control or a
 * format character or separates lines or paragraphs. Differs on purpose: the Rust refuses
 * control characters alone, so a bidi override could turn the page's warning around a name, and
 * a blank name showed as an empty bold where the page should say it gave none.
 */
export const validName = (name: string): boolean =>
  [...name].length <= NAME_MAX &&
  Str.trim(name) !== "" &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name);

/** The name a `client_id` from `register` carries. `None` for one without, or not from here. */
export const nameOf = (clientId: string): Option.Option<string> => {
  const dot = clientId.indexOf(".");
  if (dot < 0) return Option.none();
  const bytes = decodeBase64url(clientId.slice(dot + 1));
  if (bytes === undefined) return Option.none();
  let name: string;
  try {
    name = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return Option.none();
  }
  return validName(name) ? Option.some(name) : Option.none();
};

/** A code a terminal can show: 1 to 16 letters, digits and dashes. */
export const validUserCode = (code: string): boolean => /^[A-Za-z0-9-]{1,16}$/.test(code);

/** An S256 challenge: 32 bytes in unpadded base64url. */
export const validChallenge = (s: string): boolean => /^[A-Za-z0-9_-]{43}$/.test(s);

const Registration = Schema.Struct({
  // `#[serde(default)]`: missing is none; `null` is no list.
  redirect_uris: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  client_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/**
 * `POST /oauth/register` (RFC 7591). Nothing is kept: a client is only its redirect, which
 * `authorize` checks again, and its name, which travels in its `client_id`.
 */
export const register = (body: unknown, now: number): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const decoded = yield* Effect.result(Schema.decodeUnknownEffect(Registration)(body));
    if (Result.isFailure(decoded)) {
      return yield* refusalReply(badJson(decoded.failure.message.split("\n")[0] ?? ""), now);
    }
    const r = decoded.success;
    if (r.redirect_uris.length === 0 || !r.redirect_uris.every(redirectAllowed)) {
      return oauthError(
        "invalid_redirect_uri",
        "MergeLoop redirects only to a loopback address, such as http://127.0.0.1:<port>/callback, or to an https URL.",
      );
    }
    const name = r.client_name ?? null;
    if (name !== null && !validName(name)) {
      return oauthError(
        "invalid_client_metadata",
        "client_name must be 1 to 100 characters, not blank, with no control or format characters.",
      );
    }
    const id = randomToken(16);
    const clientId = name === null ? id : `${id}.${base64url(new TextEncoder().encode(name))}`;
    return json(
      201,
      sorted({
        client_id: clientId,
        client_name: name,
        redirect_uris: [...r.redirect_uris],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
    );
  });

const INVALID_REQUEST =
  "response_type%20code%20with%20an%20S256%20code_challenge%2C%20and%20a%20user_code%20of%20letters%2C%20digits%20and%20dashes";

/** `GET /oauth/authorize`: checks the request, then signs in with GitHub for the client. */
export const authorize = (d: Deps, query: URLSearchParams, now: number): Effect.Effect<Reply> => {
  const q = fields(query, [
    "response_type",
    "client_id",
    "user_code",
    "redirect_uri",
    "state",
    "code_challenge",
    "code_challenge_method",
  ]);
  if ("duplicate" in q) {
    return refusalReply(badQuery(`duplicate field \`${q.duplicate}\``), now);
  }
  // Without a redirect to trust, the error is the browser's to show.
  const redirectUri = q.redirect_uri;
  if (redirectUri === undefined || !redirectAllowed(redirectUri)) {
    return Effect.succeed(text(400, "This sign-in link has no loopback or https redirect_uri."));
  }
  const client: McpClient = {
    redirectUri,
    state: Option.fromNullishOr(q.state),
    challenge: q.code_challenge ?? "",
    name: q.client_id === undefined ? Option.none() : nameOf(q.client_id),
    userCode: Option.fromNullishOr(q.user_code),
  };
  const valid =
    q.response_type === "code" &&
    q.code_challenge_method === "S256" &&
    validChallenge(client.challenge) &&
    Option.match(client.userCode, { onNone: () => true, onSome: validUserCode });
  if (!valid) {
    // A bad link must not bounce the browser from mergeloop.ai to a site it names.
    if (hosted(client.redirectUri) !== undefined) {
      return Effect.succeed(text(400, "This sign-in link is not valid."));
    }
    const sep = client.redirectUri.includes("?") ? "&" : "?";
    let url = `${client.redirectUri}${sep}error=invalid_request&error_description=${INVALID_REQUEST}`;
    if (Option.isSome(client.state)) url += `&state=${percentEncode(client.state.value)}`;
    return Effect.succeed(redirect(url));
  }
  return mcpLogin(d, client, now);
};

/** `POST /oauth/token`: trades the one-time code and the PKCE verifier for the session token. */
export const token = (d: Deps, form: URLSearchParams, now: number): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const f = fields(form, ["grant_type", "code", "code_verifier"]);
    if ("duplicate" in f)
      return yield* refusalReply(badForm(`duplicate field \`${f.duplicate}\``), now);
    if (f.grant_type === undefined)
      return yield* refusalReply(badForm("missing field `grant_type`"), now);
    if (f.grant_type !== "authorization_code") {
      return oauthError("unsupported_grant_type", "Only authorization_code.");
    }
    if (f.code === undefined || f.code_verifier === undefined) {
      return oauthError("invalid_request", "code and code_verifier are required.");
    }
    const redeemed = yield* Effect.result(redeem(d, f.code, f.code_verifier, now));
    if (Result.isFailure(redeemed)) {
      // A 500 whatever failed, as the Rust answers here.
      const e = redeemed.failure;
      return yield* refusalReply(
        e._tag === "AuthInternal" ? e : new AuthInternal({ reason: e._tag }),
        now,
      );
    }
    return Option.match(redeemed.success, {
      onNone: () => oauthError("invalid_grant", "This sign-in expired, or was used."),
      onSome: (t) =>
        json(200, sorted({ access_token: Redacted.value(t), token_type: "Bearer" }), {
          headers: { "cache-control": "no-store" },
        }),
    });
  });
