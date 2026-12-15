// A job's request to the model proxy, decided: answered here, refused, or forwarded as exactly the
// bytes checked. In order:
// 1. the route, by its prefix: Claude Code's `/anthropic`, Codex's `/openai`; any other path, or a
//    route the recordings never showed, 404 as the Rust's (`forwards_only_the_model_apis`); a
//    query never seen on a route that was, refused as any other part of the shape;
//    Claude Code's `HEAD /anthropic/api/hello` answered here;
// 2. the grant: the route's API must be the one the granted model is spoken through, and its
//    provider must serve it with the credential (a ChatGPT plan only for OpenAI's Responses API);
// 3. the closed shape (`check.ts`): query, headers, the body read one way (`json.ts`) and field
//    by field;
// 4. what is never sent, at every depth (`deny.ts`), after the one tool a CLI always offers in a
//    supported mode is taken out;
// 5. the model, exactly the granted one; `stream: true`, since the relay meters a stream and every
//    recorded generation request streams; for the Responses API, `store: false` present, since
//    the API stores by default, and what its answer echoes (every field but `input`) within
//    `ECHO_MAX`, so the events that echo it fit the relay's bound on one event;
// 6. headers rebuilt: what the CLI sent, as checked, less its token, with the credential added.
// A refusal is in the API's own shape, naming the place and the pinned CLI, with an event for the
// job's record so a person sees why a CLI update broke a job.
import { checkBody, checkHeaders, checkRoute } from "./check.ts";
import { denied, withoutOfferedSearch } from "./deny.ts";
import {
  type Api,
  credentialHeaders,
  type Grant,
  PREFIX,
  type Upstreams,
  upstreamUrl,
} from "./grant.ts";
import { encode, type Json, parse } from "./json.ts";
import { MAX_LINE } from "./relay.ts";
import type { RouteShape, Shapes } from "./shape.ts";
import { TRANSPORT_HEADERS } from "./shape.ts";

/**
 * The most a Responses request's echoed fields (every one but `input`) may encode to. The
 * `Response` echoes them in `response.created` and again in `response.completed`, each an event
 * the relay reads whole within `MAX_LINE`. The provider's own encoding of the same values is at
 * most three times as long (a character outside the BMP, four bytes here, written as two `\u`
 * escapes, twelve), so a quarter of the bound leaves a quarter for the rest of the event.
 */
export const ECHO_MAX = MAX_LINE / 4;

/** The pinned CLI each API's requests were recorded from: what a refusal names. */
export const PINNED: Readonly<Record<Api, string>> = {
  messages: "Claude Code 2.1.332",
  responses: "Codex 0.172.0",
};

/** A request as the proxy receives it: headers by lower-case name, the body read whole. */
export interface Incoming {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | undefined;
}

/** What a refusal records for the job: what a person reads when a CLI's request was refused. */
export interface Refusal {
  readonly kind: "proxy-refused";
  readonly route: string;
  readonly at: string;
  readonly why: string;
  readonly cli: string;
}

export type Decided =
  /** Answered here, with nothing sent upstream. */
  | { readonly _tag: "Local"; readonly status: number }
  | {
      readonly _tag: "Refused";
      readonly status: number;
      readonly body: string;
      /** For the job's record; none for a path that is no model API at all. */
      readonly refusal: Refusal | undefined;
    }
  | {
      readonly _tag: "Forward";
      readonly api: Api;
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      /** The bytes sent: the encoding of `value`, which is what was checked. */
      readonly body: Uint8Array;
      readonly value: Json;
    };

/** The error body `api` uses, so the CLI reports it as the API's. */
export const errorBody = (api: Api, type: string, message: string): string =>
  JSON.stringify(
    api === "messages"
      ? { type: "error", error: { type, message } }
      : {
          error: { type, message, code: type === "invalid_request_error" ? "proxy_refused" : null },
        },
  );

/** The credential headers the CLI may send to the proxy: its job's token, never forwarded. */
const TOKEN_HEADERS: ReadonlySet<string> = new Set(["x-api-key", "authorization"]);

type Refuse = (status: number, at: string, why: string) => Decided;

/** What of `request` is decided before any grant: its route, its headers, and the local hello. */
const front = (
  request: Incoming,
  shapes: Shapes,
): Decided | { readonly api: Api; readonly shape: RouteShape; readonly refuse: Refuse } => {
  const api: Api | undefined = request.path.startsWith(`${PREFIX.messages}/`)
    ? "messages"
    : request.path.startsWith(`${PREFIX.responses}/`)
      ? "responses"
      : undefined;
  const notFound = (a: Api): Decided => ({
    _tag: "Refused",
    status: 404,
    body: errorBody(a, "not_found_error", "the model proxy serves only the model APIs"),
    refusal: undefined,
  });
  if (api === undefined) return notFound("messages");
  const refusing =
    (route: string): Refuse =>
    (status, at, why) => ({
      _tag: "Refused",
      status,
      body: errorBody(
        api,
        "invalid_request_error",
        `MergeLoop's model proxy refused this request: ${at}: ${why}. It sends only what ${PINNED[api]} was recorded sending.`,
      ),
      refusal: { kind: "proxy-refused", route, at, why, cli: PINNED[api] },
    });
  const found = checkRoute(shapes, request.method, request.path);
  if ("unseen" in found)
    return found.on === undefined
      ? notFound(api)
      : refusing(found.on)(400, found.unseen.at, found.unseen.why);
  const refuse = refusing(found.route);
  const h = checkHeaders(request.headers, found.shape);
  if (h !== undefined) return refuse(400, h.at, h.why);
  if (found.route === "HEAD /anthropic/api/hello") {
    return request.body === undefined || request.body.length === 0
      ? { _tag: "Local", status: 200 }
      : refuse(400, "body", "a body never seen on this route");
  }
  return { api, shape: found.shape, refuse };
};

/**
 * A request that carries no token, Claude Code's `HEAD /anthropic/api/hello`, decided without a
 * grant: answered here, or refused. Undefined for any request that needs one.
 */
export const decideWithoutGrant = (request: Incoming, shapes: Shapes): Decided | undefined => {
  const f = front(request, shapes);
  return "_tag" in f ? f : undefined;
};

/** `request`, decided for `grant`, against `shapes`, with `upstreams` where it would go. */
export const decide = (
  request: Incoming,
  grant: Grant,
  shapes: Shapes,
  upstreams: Upstreams,
): Decided => {
  const f = front(request, shapes);
  if ("_tag" in f) return f;
  const { api, shape, refuse } = f;
  const path = request.path.slice(PREFIX[api].length);
  const url = upstreamUrl(upstreams, grant, api, path);
  if (url === undefined)
    return refuse(400, "route", `the granted ${grant.provider} model is not served here`);
  if (request.body === undefined) return refuse(400, "body", "a request without a body");
  const parsed = parse(request.body);
  if ("error" in parsed) return refuse(400, "body", parsed.error.why);
  const u = checkBody(parsed.value, shape);
  if (u !== undefined) return refuse(400, u.at, u.why);
  const value = withoutOfferedSearch(parsed.value);
  const d = denied(value);
  if (d !== undefined) return refuse(400, d.at, d.why);
  const body = value as { readonly [k: string]: Json };
  if (body.model !== grant.model) return refuse(400, "body.model", "a model other than the job's");
  if (body.stream !== true)
    return refuse(400, "body.stream", "a request that does not stream its answer");
  if (api === "responses" && body.store !== false)
    return refuse(400, "body.store", "storage not turned off");
  if (api === "responses") {
    const { input: _, ...echoed } = body;
    if (encode(echoed).length > ECHO_MAX)
      return refuse(400, "body", `fields the answer echoes longer than ${ECHO_MAX} bytes`);
  }
  const credential = credentialHeaders(grant, api);
  if (credential === undefined)
    return {
      _tag: "Refused",
      status: 502,
      body: errorBody(api, "api_error", "the workspace's credential cannot be sent"),
      refusal: undefined,
    };
  const headers: Record<string, string> = {};
  for (const [name, v] of Object.entries(request.headers))
    if (!TRANSPORT_HEADERS.has(name) && !TOKEN_HEADERS.has(name)) headers[name] = v;
  Object.assign(headers, credential);
  if (grant.credential.kind === "chatgpt" && headers.originator === undefined)
    headers.originator = "codex_exec";
  return { _tag: "Forward", api, url, headers, body: encode(value), value };
};
