// Sending one request to GitHub: `send` in `crates/github/src/app.rs`, on Effect's `HttpClient`,
// so the same code runs on Workers (fetch) and in tests (a fake client). It retries a 5xx, a
// network failure or a timeout, building the request anew each attempt so its token is fresh.
//
// Differs on purpose from the Rust:
// - A rate limit is never waited for. The first response that shows one fails with
//   `GitHubRateLimited`, carrying when it lifts, and no further request goes out.
// - Redirects are followed here, not by `fetch`: each hop is a subrequest a Worker is charged
//   for, so each is counted, and the token goes only to GitHub's own API host.
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { HttpClient, HttpClientError } from "effect/http";
import { FetchHttpClient, HttpBody, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { type GitHubError, GitHubFailed, GitHubRateLimited } from "../errors.ts";
import { type Json, parseBody, WireError } from "../wire/json.ts";
import { countOne, ensureBudget } from "./RequestCount.ts";
import { type HeaderValues, retryAfter } from "./rateLimit.ts";

export const API = "https://api.github.com";
/** The Rust's: `mergeloop/` and the crate's version. */
export const USER_AGENT = "mergeloop/0.1.0";
/** How many times a retried request goes out before its transient failure counts. */
export const ATTEMPTS = 5;
/** The wait before the second attempt, doubling after each: 1, 2, 4, 8 seconds. */
const FIRST_BACKOFF_MS = 1000;
/** reqwest's timeout in the Rust: for each attempt, its body read too. */
const TIMEOUT = "60 seconds";
/** The longest a rate limit is said to last, whatever a header says: a day. */
export const MAX_RATE_LIMIT_SECS = 86_400;
/** The most redirects one attempt follows, as a job log's one to its storage: the next fails. */
const MAX_HOPS = 5;

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A request to `API + path` with GitHub's headers, as `api_headers` and `bearer_auth` set them. */
export const githubRequest = (
  method: Method,
  path: string,
  token: Redacted.Redacted<string> | string,
  body?: Json,
): HttpClientRequest.HttpClientRequest => {
  const req = HttpClientRequest.make(method)(`${API}${path}`).pipe(
    HttpClientRequest.setHeaders({
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": USER_AGENT,
    }),
    HttpClientRequest.bearerToken(token),
  );
  return body === undefined ? req : HttpClientRequest.bodyJsonUnsafe(req, body);
};

/** A response: its status and headers, and its body as `read` took it. */
export interface Sent<B> {
  /** Where the answer came from: the last hop's URL. */
  readonly url: string;
  /** Whether every request of the exchange, the last one too, carried the caller's token. */
  readonly carriedToken: boolean;
  readonly status: number;
  readonly headers: HeaderValues;
  readonly body: B;
}

/**
 * What a body read gives: the text the rate-limit check reads, and the value. A stream gives no
 * text: only its status and headers can show a rate limit.
 */
interface Read<B> {
  readonly text: string;
  readonly value: B;
}

type Failure = HttpClientError.HttpClientError | { readonly _tag: "TimeoutError" } | GitHubFailed;

/** A transport failure, said without the request's URL, which Effect's message carries. */
const describe = (e: Failure): string =>
  e._tag === "TimeoutError"
    ? "timed out after 60s"
    : e._tag === "GitHubFailed"
      ? e.reason
      : `${e.reason._tag}${"description" in e.reason && e.reason.description !== undefined ? `: ${e.reason.description}` : ""}`;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * The next hop of a redirect, as `fetch` would make it, from what the exchange carries across its
 * hops rather than what the last hop looks like: the original request's method, which decides
 * whether the exchange may leave GitHub's API host at all. Refused, as a failure that names no
 * URL: a location that is no URL; a scheme but `https:`; and any hop off the API host of a request
 * that was not a GET at first, whatever a 303 made of it since. Off the host, the hop carries
 * nothing of GitHub's, and nothing it leads to carries the token again.
 */
const hop = (
  what: string,
  original: string,
  from: HttpClientRequest.HttpClientRequest,
  status: number,
  location: string,
): HttpClientRequest.HttpClientRequest | GitHubFailed => {
  const fail = (why: string) => new GitHubFailed({ reason: `${what}: a redirect ${why}` });
  let to: URL;
  try {
    to = new URL(location, from.url);
  } catch {
    return fail("to a location that is no URL");
  }
  // An allow-list: `https:` alone.
  if (to.protocol !== "https:") return fail("that is not https");
  if (to.origin !== new URL(API).origin) {
    if (original !== "GET") return fail(`of a ${original} to another host`);
    return HttpClientRequest.get(to.href, { headers: { "user-agent": USER_AGENT } });
  }
  const toGet = status === 303 || ((status === 301 || status === 302) && from.method === "POST");
  // On the API host, the request goes on with its headers: the token, if it still has it.
  const next = HttpClientRequest.setUrl(from, to.href);
  return toGet
    ? HttpClientRequest.setBody(HttpClientRequest.setMethod(next, "GET"), HttpBody.empty)
    : next;
};

/** Lets go of a response's body unread: on Workers an unread body holds its connection. */
const release = (res: HttpClientResponse.HttpClientResponse): Effect.Effect<void> =>
  Option.match(HttpClientResponse.toWeb(res), {
    onNone: () => Effect.ignore(Stream.runDrain(res.stream)),
    onSome: (web) => Effect.promise(() => web.body?.cancel().catch(() => {}) ?? Promise.resolve()),
  });

/** An answer as it arrives: its status, its headers, and whether its request carried the token. */
export interface Heard {
  readonly status: number;
  readonly headers: HeaderValues;
  readonly carriedToken: boolean;
}

const sendWith = <B>(
  client: HttpClient.HttpClient,
  what: string,
  build: Effect.Effect<HttpClientRequest.HttpClientRequest, GitHubError>,
  read: (
    res: HttpClientResponse.HttpClientResponse,
  ) => Effect.Effect<Read<B>, HttpClientError.HttpClientError | GitHubFailed>,
  retries: boolean,
  follow = true,
  heard?: (answer: Heard) => void,
): Effect.Effect<Sent<B>, GitHubError> =>
  Effect.gen(function* () {
    let backoffMs = FIRST_BACKOFF_MS;
    for (let attempt = 1; ; attempt++) {
      let request = yield* build;
      // Carried across the hops: the original method, and whether the token went with every
      // request so far, as only a request that carried it can say GitHub refused it.
      const original = request.method;
      let carried = request.headers.authorization !== undefined;
      const exchange = Effect.gen(function* () {
        for (let hops = 0; ; hops++) {
          yield* countOne;
          const res = yield* client
            .execute(request)
            .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
          // Told before anything is made of it: a retry, a limit or a failure.
          heard?.({ status: res.status, headers: res.headers, carriedToken: carried });
          // Refusing redirects, any 3xx is one: none is an answer of the resource asked for.
          if (!follow && res.status >= 300 && res.status < 400) {
            yield* release(res);
            return yield* new GitHubFailed({ reason: `${what}: a redirect, not followed` });
          }
          const location = res.headers.location;
          if (!REDIRECTS.has(res.status) || location === undefined) return res;
          yield* release(res);
          if (hops >= MAX_HOPS) {
            return yield* new GitHubFailed({ reason: `${what}: more than ${MAX_HOPS} redirects` });
          }
          const next = hop(what, original, request, res.status, location);
          if (next instanceof GitHubFailed) return yield* next;
          request = next;
          carried &&= request.headers.authorization !== undefined;
        }
      });
      const sent = yield* exchange.pipe(
        Effect.flatMap((res) => {
          const got = {
            url: request.url,
            carriedToken: carried,
            status: res.status,
            headers: res.headers,
          };
          // A rate limit the status and headers show needs no body: a body lost after them
          // must not turn a known limit, and its time, into a failure to retry.
          return retryAfter(res.status, res.headers, "", 0, 0)?.kind === "rateLimit"
            ? Effect.as(release(res), { ...got, text: "", read: Option.none<B>() })
            : Effect.map(read(res), (r) => ({ ...got, text: r.text, read: Option.some(r.value) }));
        }),
        Effect.timeout(TIMEOUT),
        Effect.result,
      );
      // A budget spent, or too many redirects, is the call's answer: never retried.
      if (Result.isFailure(sent) && sent.failure instanceof GitHubFailed) {
        return yield* sent.failure;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const retry = Result.isSuccess(sent)
        ? retryAfter(
            sent.success.status,
            sent.success.headers,
            sent.success.text,
            backoffMs,
            Math.floor(nowMs / 1000),
          )
        : ({ kind: "backoff", waitMs: backoffMs } as const);
      if (retry?.kind === "rateLimit") {
        // Clamped: a header past what a date holds still gives a time, and a wait of zero one
        // strictly later than now, so an alarm set for it does not fire at once, again and again.
        const secs = Math.min(Math.max(retry.waitSecs, 1), MAX_RATE_LIMIT_SECS);
        return yield* new GitHubRateLimited({ until: DateTime.makeUnsafe(nowMs + secs * 1000) });
      }
      if (retry !== undefined && retries && attempt < ATTEMPTS) {
        const failure = Result.isSuccess(sent)
          ? String(sent.success.status)
          : describe(sent.failure as Failure);
        yield* ensureBudget;
        yield* Effect.logWarning("GitHub request failed, retrying").pipe(
          Effect.annotateLogs({ what, attempt, failure, waitMs: retry.waitMs }),
        );
        yield* Effect.sleep(retry.waitMs);
        backoffMs *= 2;
        continue;
      }
      if (Result.isFailure(sent)) {
        // A request sent once and lost may have been done: the caller must find out.
        const once = retries ? "" : ", sent once: GitHub may have done it";
        return yield* new GitHubFailed({
          reason: `${what}: ${describe(sent.failure as Failure)}${once}`,
        });
      }
      const { url, carriedToken, status, headers, read: body } = sent.success;
      // No body was read only for a rate limit, which was the answer above.
      if (Option.isNone(body)) {
        return yield* new GitHubFailed({ reason: `${what}: a rate limit that gave no time` });
      }
      return { url, carriedToken, status, headers, body: body.value };
    }
  });

/** How a request is sent: set by what repeating it does, and by what its answer may be. */
export interface SendOptions {
  /**
   * Retry a 5xx, a network failure or a timeout. True only for a request that is harmless to
   * repeat: a read, or a write that sets a state. A request that creates something goes once.
   */
  readonly retries: boolean;
  /**
   * Follow a redirect (by default). `false`: any 3xx fails the call, so its answer is the one the
   * request to `API + path` that carried the token got, in one request: `fetch` is told
   * `redirect: "manual"`, so it follows none itself.
   */
  readonly redirects?: boolean;
  /** The most bytes of a body held: past it, the call fails. By default `MAX_TEXT_BYTES`. */
  readonly maxBytes?: number;
  /** Told of each answer as it arrives, every hop and every try (`Heard`). */
  readonly heard?: (answer: Heard) => void;
}

/**
 * The most of an answer `sendText` holds, a bound on what GitHub can make a Worker of 128 MiB
 * hold: well past any page or GraphQL answer this client reads. A job log streams instead.
 */
export const MAX_TEXT_BYTES = 16 * 1024 * 1024;

/** The body as text, failing once it passes `max` bytes: never held past it. */
const boundedText = (
  what: string,
  res: HttpClientResponse.HttpClientResponse,
  max: number,
): Effect.Effect<string, HttpClientError.HttpClientError | GitHubFailed> => {
  const tooLarge = () => new GitHubFailed({ reason: `${what}: an answer past ${max} bytes` });
  const length = Number(res.headers["content-length"]);
  if (Number.isFinite(length) && length > max) {
    return Effect.andThen(release(res), Effect.fail(tooLarge()));
  }
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  return Stream.runForEach(
    Stream.catchIf(
      res.stream,
      (e) => e.reason._tag === "EmptyBodyError",
      () => Stream.empty,
    ),
    (chunk) => {
      total += chunk.length;
      if (total > max) return Effect.fail(tooLarge());
      chunks.push(chunk);
      return Effect.void;
    },
  ).pipe(
    Effect.map(() => {
      const all = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) {
        all.set(c, at);
        at += c.length;
      }
      return new TextDecoder().decode(all);
    }),
  );
};

/** The status and the whole body, as text, up to `options.maxBytes`. */
export const sendText = (
  client: HttpClient.HttpClient,
  what: string,
  build: Effect.Effect<HttpClientRequest.HttpClientRequest, GitHubError>,
  options: SendOptions = { retries: true },
): Effect.Effect<Sent<string>, GitHubError> =>
  sendWith(
    client,
    what,
    build,
    (res) =>
      Effect.map(boundedText(what, res, options.maxBytes ?? MAX_TEXT_BYTES), (text) => ({
        text,
        value: text,
      })),
    options.retries,
    options.redirects ?? true,
    options.heard,
  );

/**
 * The status, and for a 2xx, what `consume` makes of the body as it streams in, so a large body
 * is never held whole; no body streams as an empty one. Another status reads its body as text.
 * A failure mid-stream retries the whole request, with `consume` started anew.
 */
export const sendStream = <A>(
  client: HttpClient.HttpClient,
  what: string,
  build: Effect.Effect<HttpClientRequest.HttpClientRequest, GitHubError>,
  consume: (
    body: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>,
  ) => Effect.Effect<A, HttpClientError.HttpClientError>,
  heard?: (answer: Heard) => void,
): Effect.Effect<Sent<{ readonly ok: A } | { readonly text: string }>, GitHubError> =>
  sendWith<{ readonly ok: A } | { readonly text: string }>(
    client,
    what,
    build,
    (res) =>
      res.status >= 200 && res.status < 300
        ? Effect.map(
            consume(
              Stream.catchIf(
                res.stream,
                (e) => e.reason._tag === "EmptyBodyError",
                () => Stream.empty,
              ),
            ),
            (ok) => ({ text: "", value: { ok } }),
          )
        : Effect.map(boundedText(what, res, MAX_TEXT_BYTES), (text) => ({ text, value: { text } })),
    true,
    true,
    heard,
  );

/**
 * A buffered response's body as JSON, as the Rust's `request` reads it. An integer past what
 * JavaScript holds exactly fails the call, naming its field.
 */
export const jsonOf = (what: string, sent: Sent<string>): Effect.Effect<Sent<Json>, GitHubFailed> =>
  Effect.try({
    try: () => ({ ...sent, body: parseBody(sent.body) }),
    catch: (e) =>
      new GitHubFailed({ reason: `${what}: ${e instanceof WireError ? e.message : String(e)}` }),
  });

export const isSuccess = (status: number): boolean => status >= 200 && status < 300;
