// An MCP client that signs in through the browser: `McpClient` of `crates/web/src/auth.rs`, as
// the `mp_mcp` cookie and a consent row carry it, and where its answer goes.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { base64url, decodeBase64url } from "./crypto.ts";
import { percentEncode } from "./http.ts";
import { redirectAllowed } from "./redirects.ts";

/** Where to send its one-time code, the `state` to send with it, and its PKCE challenge. */
export interface McpClient {
  readonly redirectUri: string;
  readonly state: Option.Option<string>;
  readonly challenge: string;
  /** The name it registered with, for the consent page. */
  readonly name: Option.Option<string>;
  /** The code its terminal shows, for the consent page. */
  readonly userCode: Option.Option<string>;
}

/** Its JSON, serde's: field order kept, `None` as `null`. */
export interface McpClientEncoded {
  readonly redirect_uri: string;
  readonly state: string | null;
  readonly challenge: string;
  readonly name: string | null;
  readonly user_code: string | null;
}

const optional = Schema.OptionFromNullOr(Schema.String).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(null)),
);

export const McpClient: Schema.Codec<McpClient, McpClientEncoded> = Schema.Struct({
  redirectUri: Schema.String,
  state: optional,
  challenge: Schema.String,
  name: optional,
  userCode: optional,
}).pipe(
  Schema.encodeKeys({ redirectUri: "redirect_uri", userCode: "user_code" }),
) as unknown as Schema.Codec<McpClient, McpClientEncoded>;

const McpClientJson = Schema.fromJsonString(McpClient);

/** As the consent row keeps it. */
export const encodeClient = (client: McpClient): string => Schema.encodeSync(McpClientJson)(client);

export const decodeClient = (json: string): Option.Option<McpClient> =>
  Schema.decodeUnknownOption(McpClientJson)(json);

/** As the `mp_mcp` cookie carries it: base64url JSON. */
export const clientCookie = (client: McpClient): string =>
  base64url(new TextEncoder().encode(encodeClient(client)));

/**
 * The client a cookie names, if its redirect is one a client may have. Anyone who can plant a
 * cookie can plant this one: its code still waits on the consent page, which names the site.
 */
export const clientOfCookie = (value: string): Option.Option<McpClient> => {
  const bytes = decodeBase64url(value);
  if (bytes === undefined) return Option.none();
  let json: string;
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return Option.none();
  }
  return Option.filter(decodeClient(json), (c) => redirectAllowed(c.redirectUri));
};

/** Back to the client, with the one-time code or OAuth's error, and its `state`. */
export const mcpRedirect = (
  client: McpClient,
  result: { readonly code: string } | { readonly error: string },
): string => {
  let query =
    "code" in result
      ? `code=${result.code}`
      : `error=access_denied&error_description=${percentEncode(result.error)}`;
  if (Option.isSome(client.state)) query += `&state=${percentEncode(client.state.value)}`;
  const sep = client.redirectUri.includes("?") ? "&" : "?";
  return `${client.redirectUri}${sep}${query}`;
};
