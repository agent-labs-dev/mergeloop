// MCP's OAuth sign-in: `crates/web/src/oauth.rs`. Its JSON is `serde_json::json!`'s, whose keys
// serde_json sorts, so each object's fields are in alphabetical order here.
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";
import { exempt, group } from "../Agent.ts";
import { Body } from "../Errors.ts";
import { Redirect } from "./Auth.ts";

const OAUTH = "MCP's OAuth sign-in.";

/** RFC 9728: who issues the MCP server's tokens. */
export interface ResourceMetadata {
  readonly authorization_servers: ReadonlyArray<string>;
  readonly bearer_methods_supported: ReadonlyArray<string>;
  readonly resource: string;
}
export const ResourceMetadata: Schema.Codec<ResourceMetadata> = Schema.Struct({
  authorization_servers: Schema.Array(Schema.String),
  bearer_methods_supported: Schema.Array(Schema.String),
  resource: Schema.String,
});

/** RFC 8414. */
export interface ServerMetadata {
  readonly authorization_endpoint: string;
  readonly code_challenge_methods_supported: ReadonlyArray<string>;
  readonly grant_types_supported: ReadonlyArray<string>;
  readonly issuer: string;
  readonly registration_endpoint: string;
  readonly response_types_supported: ReadonlyArray<string>;
  readonly token_endpoint: string;
  readonly token_endpoint_auth_methods_supported: ReadonlyArray<string>;
}
export const ServerMetadata: Schema.Codec<ServerMetadata> = Schema.Struct({
  authorization_endpoint: Schema.String,
  code_challenge_methods_supported: Schema.Array(Schema.String),
  grant_types_supported: Schema.Array(Schema.String),
  issuer: Schema.String,
  registration_endpoint: Schema.String,
  response_types_supported: Schema.Array(Schema.String),
  token_endpoint: Schema.String,
  token_endpoint_auth_methods_supported: Schema.Array(Schema.String),
});

/** RFC 7591's answer, a 201. */
export interface RegisteredClient {
  readonly client_id: string;
  readonly client_name: string | null;
  readonly grant_types: ReadonlyArray<string>;
  readonly redirect_uris: ReadonlyArray<string>;
  readonly response_types: ReadonlyArray<string>;
  readonly token_endpoint_auth_method: string;
}
export const RegisteredClient: Schema.Codec<RegisteredClient> = Schema.Struct({
  client_id: Schema.String,
  client_name: Schema.NullOr(Schema.String),
  grant_types: Schema.Array(Schema.String),
  redirect_uris: Schema.Array(Schema.String),
  response_types: Schema.Array(Schema.String),
  token_endpoint_auth_method: Schema.String,
}).pipe(HttpApiSchema.status(201));

export interface TokenAnswer {
  readonly access_token: string;
  readonly token_type: string;
}
export const TokenAnswer: Schema.Codec<TokenAnswer> = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.String,
});

/** RFC 6749's error, a 400: the one JSON refusal, beside the plain-text ones. */
export interface OAuthError {
  readonly error: string;
  readonly error_description: string;
}
export const OAuthError: Schema.Codec<OAuthError> = Schema.Struct({
  error: Schema.String,
  error_description: Schema.String,
}).pipe(HttpApiSchema.status(400));

/** The consent page. */
export const Page = Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/html" }));

export class OAuthGroup extends group(
  "oauth",
  exempt(
    HttpApiEndpoint.get("resource", "/.well-known/oauth-protected-resource", {
      success: ResourceMetadata,
    }),
    OAUTH,
  ),
  exempt(
    HttpApiEndpoint.get("resourceMcp", "/.well-known/oauth-protected-resource/mcp", {
      success: ResourceMetadata,
    }),
    OAUTH,
  ),
  exempt(
    HttpApiEndpoint.get("server", "/.well-known/oauth-authorization-server", {
      success: ServerMetadata,
    }),
    OAUTH,
  ),
  exempt(
    HttpApiEndpoint.post("register", "/oauth/register", {
      payload: Schema.Struct({
        redirect_uris: Schema.optionalKey(Schema.Array(Schema.String)),
        client_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
      success: RegisteredClient,
      error: OAuthError,
    }).middleware(Body),
    OAUTH,
  ),
  exempt(
    HttpApiEndpoint.get("authorize", "/oauth/authorize", {
      query: {
        response_type: Schema.optionalKey(Schema.String),
        client_id: Schema.optionalKey(Schema.String),
        user_code: Schema.optionalKey(Schema.String),
        redirect_uri: Schema.optionalKey(Schema.String),
        state: Schema.optionalKey(Schema.String),
        code_challenge: Schema.optionalKey(Schema.String),
        code_challenge_method: Schema.optionalKey(Schema.String),
      },
      success: Redirect,
    }),
    OAUTH,
  ),
  exempt(
    HttpApiEndpoint.post("token", "/oauth/token", {
      payload: Schema.Struct({
        grant_type: Schema.String,
        code: Schema.optionalKey(Schema.String),
        code_verifier: Schema.optionalKey(Schema.String),
      }).pipe(HttpApiSchema.asFormUrlEncoded()),
      success: TokenAnswer,
      error: OAuthError,
    }).middleware(Body),
    OAUTH,
  ),
  exempt(
    HttpApiEndpoint.get("consent", "/oauth/consent", {
      query: { request: Schema.optionalKey(Schema.String) },
      success: Page,
    }),
    OAUTH,
  ),
  exempt(
    HttpApiEndpoint.post("answer", "/oauth/consent", {
      payload: Schema.Struct({
        request: Schema.String,
        decision: Schema.Literals(["allow", "deny"]),
      }).pipe(HttpApiSchema.asFormUrlEncoded()),
      success: Redirect,
    }).middleware(Body),
    OAUTH,
  ),
) {}
