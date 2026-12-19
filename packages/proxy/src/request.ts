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
//    the API stores by default, and what its answer echoes (every field but `input`), however a
//    provider encodes it, within `ECHO_MAX`, so the events that echo it fit the relay's bound;
// 6. headers rebuilt: what the CLI sent, as checked, less its token, with the credential added.
// A refusal is in the API's own shape, naming the place and the pinned CLI, with an event for the
// job's record so a person sees why a CLI update broke a job.
import { checkBody, checkHeaders, checkRoute } from "./check.ts";
import { denied, withoutOfferedSearch } from "./deny.ts";
import {
  type Api,
  apiOf,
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
 * The most bytes a JSON encoder may write `v` in, whatever it chooses to escape: every character
 * of a string or key as a `\u` escape, six bytes for each UTF-16 unit (a character outside the BMP
 * is two, twelve bytes), which no other escape exceeds; a number in at most `NUMBER_MAX`
 * characters; `true`, `false` and `null` as themselves; the structure compact, as a provider's
 * event is one `data:` line.
 */
export const worstEncoded = (v: Json): number => {
  if (v === null || v === true) return 4;
  if (v === false) return 5;
  if (typeof v === "number") return NUMBER_MAX;
  if (typeof v === "string") return 2 + 6 * v.length;
  if (Array.isArray(v)) {
    let n = 2 + Math.max(0, v.length - 1);
    for (const x of v as ReadonlyArray<Json>) n += worstEncoded(x);
    return n;
  }
  const entries = Object.entries(v as { readonly [k: string]: Json });
  let n = 2 + Math.max(0, entries.length - 1);
  for (const [k, x] of entries) n += worstEncoded(k) + 1 + worstEncoded(x);
  return n;
};

/**
 * The longest a JSON encoder writes a number: in its shortest round trip, or to 17 significant
 * digits in exponent form (`-1.2345678901234567e-308`, 24) or fixed down to 10^-7, as
 * `toPrecision` writes it (`-0.00000012345678901234567`, 26). A whole number this proxy passes
 * has at most 16 digits.
 */
export const NUMBER_MAX = 26;

/**
 * What a Responses answer's event carries besides the request's echoed fields: the `Response`'s
 * own ids, status, times and usage, the defaults the provider adds to what it echoes, and the
 * model's output. An answer whose own part fits it is never cut for its echo; one whose output
 * alone passes it may be, as an output past `MAX_LINE` always could: the request's echo takes at
 * most the rest of the event, never the output's part.
 */
export const ECHO_ALLOWANCE = 256 * 1024;

/**
 * The most a Responses request's echoed fields (every one but `input`) may take, encoded at worst
 * (`worstEncoded`): the `Response` echoes them in `response.created` and `response.completed`,
 * each an event the relay reads whole within `MAX_LINE`, with `ECHO_ALLOWANCE` left for the rest.
 */
export const ECHO_MAX = MAX_LINE - ECHO_ALLOWANCE;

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

/** The body checked for the job's `model` on its route's `shape`: refused, or the value sent. */
const checkedBody = (
  request: Incoming,
  model: string,
  api: Api,
  shape: RouteShape,
  refuse: Refuse,
): Decided | { readonly _tag: "Checked"; readonly value: Json } => {
  if (request.body === undefined) return refuse(400, "body", "a request without a body");
  const parsed = parse(request.body);
  if ("error" in parsed) return refuse(400, "body", parsed.error.why);
  const u = checkBody(parsed.value, shape);
  if (u !== undefined) return refuse(400, u.at, u.why);
  const value = withoutOfferedSearch(parsed.value);
  const d = denied(value);
  if (d !== undefined) return refuse(400, d.at, d.why);
  const body = value as { readonly [k: string]: Json };
  if (body.model !== model) return refuse(400, "body.model", "a model other than the job's");
  if (body.stream !== true)
    return refuse(400, "body.stream", "a request that does not stream its answer");
  if (api === "responses" && body.store !== false)
    return refuse(400, "body.store", "storage not turned off");
  if (api === "responses") {
    const { input: _, ...echoed } = body;
    if (worstEncoded(echoed) > ECHO_MAX)
      return refuse(400, "body", `fields the answer echoes could encode past ${ECHO_MAX} bytes`);
  }
  return { _tag: "Checked", value };
};

/** Why a body is refused whose encoding is longer than the bytes the CLI sent. */
export const ENCODES_LONGER = "a body that encodes longer than it was sent";

/**
 * `request` checked for the job's `provider` and `model`, before any credential is read: its
 * route, the route's API the granted model's, its headers and body as `decide` checks them, and
 * what would be sent no longer than what was. Only where it goes is left, which the credential
 * says. A refusal, or none for a request `decide` may then forward.
 */
export const check = (
  request: Incoming,
  provider: Grant["provider"],
  model: string,
  shapes: Shapes,
): Exclude<Decided, { readonly _tag: "Forward" }> | undefined => {
  // Nothing here forwards: that is `decide`'s, with the credential.
  const refused = (d: Decided) => (d._tag === "Forward" ? undefined : d);
  const f = front(request, shapes);
  if ("_tag" in f) return refused(f);
  if (apiOf(provider, model) !== f.api)
    return refused(f.refuse(400, "route", `the granted ${provider} model is not served here`));
  const c = checkedBody(request, model, f.api, f.shape, f.refuse);
  if (c._tag !== "Checked") return refused(c);
  if (encode(c.value).length > (request.body?.length ?? 0))
    return {
      _tag: "Refused",
      status: 400,
      body: errorBody(f.api, "invalid_request_error", ENCODES_LONGER),
      refusal: undefined,
    };
  return undefined;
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
  const c = checkedBody(request, grant.model, api, shape, refuse);
  if (c._tag !== "Checked") return c;
  const { value } = c;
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
