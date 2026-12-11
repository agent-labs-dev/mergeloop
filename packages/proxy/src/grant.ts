// What a job's token is for, and where its requests go: `Api`, `Credential` and `Upstreams` of
// `crates/executor/src/proxy.rs`.
import * as Redacted from "effect/Redacted";

export type Provider = "anthropic" | "openai" | "openrouter";

/** The APIs the CLIs speak: Claude Code the Messages API, Codex the Responses API. */
export type Api = "messages" | "responses";

/** Where the proxy serves each API: a job's base URL is the proxy's, then this. */
export const PREFIX: Readonly<Record<Api, string>> = {
  messages: "/anthropic",
  responses: "/openai",
};

/** The API a job's agent uses for `model` from `provider`: Claude Code for Anthropic's models. */
export const apiOf = (provider: Provider, model: string): Api =>
  provider === "anthropic" || (provider === "openrouter" && model.startsWith("anthropic/"))
    ? "messages"
    : "responses";

/** What a job's model may be called with: the workspace's key, or its ChatGPT plan's login. */
export type Credential =
  | { readonly kind: "apiKey"; readonly key: Redacted.Redacted<string> }
  /** Only Codex's backend takes it: OpenAI's models, through the Responses API. */
  | {
      readonly kind: "chatgpt";
      readonly accessToken: Redacted.Redacted<string>;
      readonly accountId: string;
    };

/** What a job was granted: exactly this provider's model, with this credential. */
export interface Grant {
  readonly provider: Provider;
  readonly model: string;
  readonly credential: Credential;
}

/** Where each provider's APIs are. Others in tests. */
export interface Upstreams {
  readonly anthropic: string;
  readonly openai: string;
  /** Both of OpenRouter's APIs: `/v1/messages` and `/v1/responses`. */
  readonly openrouter: string;
  /** The Responses API on a ChatGPT plan, without `/v1`. */
  readonly chatgpt: string;
}

export const UPSTREAMS: Upstreams = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  openrouter: "https://openrouter.ai/api",
  chatgpt: "https://chatgpt.com/backend-api/codex",
};

/**
 * The URL of `path` (after the API's prefix) in `api`, for `grant`: none where its provider does
 * not serve that API with its credential.
 */
export const upstreamUrl = (
  upstreams: Upstreams,
  grant: Grant,
  api: Api,
  path: string,
): string | undefined => {
  if (apiOf(grant.provider, grant.model) !== api) return undefined;
  if (grant.credential.kind === "chatgpt") {
    if (grant.provider !== "openai" || api !== "responses" || !path.startsWith("/v1/"))
      return undefined;
    return `${upstreams.chatgpt}${path.slice("/v1".length)}`;
  }
  const base =
    grant.provider === "anthropic"
      ? upstreams.anthropic
      : grant.provider === "openai"
        ? upstreams.openai
        : upstreams.openrouter;
  return `${base}${path}`;
};

/** A header value HTTP takes: visible ASCII and inner spaces, nothing that ends a line. */
const headerSafe = (v: string) => /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(v);

/**
 * The headers that carry `grant`'s credential upstream, for `api`: Anthropic's own key header
 * where Anthropic serves the Messages API, a bearer token otherwise, and a ChatGPT plan's account.
 * None when the credential cannot be a header.
 */
export const credentialHeaders = (
  grant: Grant,
  api: Api,
): Readonly<Record<string, string>> | undefined => {
  const c = grant.credential;
  if (c.kind === "chatgpt") {
    const token = Redacted.value(c.accessToken);
    if (!headerSafe(token) || !headerSafe(c.accountId)) return undefined;
    return { authorization: `Bearer ${token}`, "chatgpt-account-id": c.accountId };
  }
  const key = Redacted.value(c.key);
  if (!headerSafe(key)) return undefined;
  return grant.provider === "anthropic" && api === "messages"
    ? { "x-api-key": key }
    : { authorization: `Bearer ${key}` };
};
