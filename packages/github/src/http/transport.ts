// Sending one request to GitHub: `send` in `crates/github/src/app.rs`, on Effect's `HttpClient`,
// so the same code runs on Workers (fetch) and in tests (a fake client). It retries a 5xx or a
// network failure, building the request anew each attempt so its token is fresh.
//
// Differs on purpose: a rate limit is never waited for, where the Rust sleeps up to 10 minutes
// inside the call. The first response that shows one fails with `GitHubRateLimited`, carrying when
// it lifts, and no further request goes out: the caller sets an alarm for then.
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { HttpClientRequest } from "effect/http";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import type * as Stream from "effect/Stream";
import { type GitHubError, GitHubFailed, GitHubRateLimited } from "../errors.ts";
import { type Json, parseBody } from "../wire/json.ts";
import { countOne } from "./RequestCount.ts";
import { type HeaderValues, retryAfter } from "./rateLimit.ts";

export const API = "https://api.github.com";
/** The Rust's: `mergeloop/` and the crate's version. */
export const USER_AGENT = "mergeloop/0.1.0";
/** How many times a request goes out before its transient failure counts. */
export const ATTEMPTS = 5;
/** The wait before the second attempt, doubling after each. */
const FIRST_BACKOFF_MS = 1000;
/** reqwest's timeout in the Rust: for the whole request, its body read too. */
const TIMEOUT = "60 seconds";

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

const describe = (
  e: HttpClientError.HttpClientError | { readonly _tag: "TimeoutError" },
): string => (e._tag === "TimeoutError" ? "timed out after 60s" : e.message);

const sendWith = <B>(
  client: HttpClient.HttpClient,
  what: string,
  build: Effect.Effect<HttpClientRequest.HttpClientRequest, GitHubError>,
  read: (
    res: HttpClientResponse.HttpClientResponse,
  ) => Effect.Effect<Read<B>, HttpClientError.HttpClientError>,
): Effect.Effect<Sent<B>, GitHubError> =>
  Effect.gen(function* () {
    let backoffMs = FIRST_BACKOFF_MS;
    for (let attempt = 1; ; attempt++) {
      const request = yield* build;
      yield* countOne;
      const sent = yield* client.execute(request).pipe(
        Effect.flatMap((res) =>
          Effect.map(read(res), (r) => ({ status: res.status, headers: res.headers, ...r })),
        ),
        Effect.timeout(TIMEOUT),
        Effect.result,
      );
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
        return yield* new GitHubRateLimited({
          until: DateTime.makeUnsafe(nowMs + retry.waitSecs * 1000),
        });
      }
      if (retry !== undefined && attempt < ATTEMPTS) {
        const failure = Result.isSuccess(sent)
          ? String(sent.success.status)
          : describe(sent.failure as never);
        yield* Effect.logWarning("GitHub request failed, retrying").pipe(
          Effect.annotateLogs({ what, attempt, failure, waitMs: retry.waitMs }),
        );
        yield* Effect.sleep(retry.waitMs);
        backoffMs *= 2;
        continue;
      }
      if (Result.isFailure(sent)) {
        return yield* new GitHubFailed({ reason: `${what}: ${describe(sent.failure as never)}` });
      }
      const { status, headers, value } = sent.success;
      return { status, headers, body: value };
    }
  });

/** The status and the whole body, as text. */
export const sendText = (
  client: HttpClient.HttpClient,
  what: string,
  build: Effect.Effect<HttpClientRequest.HttpClientRequest, GitHubError>,
): Effect.Effect<Sent<string>, GitHubError> =>
  sendWith(client, what, build, (res) => Effect.map(res.text, (text) => ({ text, value: text })));

/**
 * The status, and for a 2xx, what `consume` makes of the body as it streams in, so a large body
 * is never held whole. Another status reads its body as text. A failure mid-stream retries the
 * whole request, with `consume` started anew.
 */
export const sendStream = <A>(
  client: HttpClient.HttpClient,
  what: string,
  build: Effect.Effect<HttpClientRequest.HttpClientRequest, GitHubError>,
  consume: (
    body: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>,
  ) => Effect.Effect<A, HttpClientError.HttpClientError>,
): Effect.Effect<Sent<{ readonly ok: A } | { readonly text: string }>, GitHubError> =>
  sendWith<{ readonly ok: A } | { readonly text: string }>(client, what, build, (res) =>
    res.status >= 200 && res.status < 300
      ? Effect.map(consume(res.stream), (ok) => ({ text: "", value: { ok } }))
      : Effect.map(res.text, (text) => ({ text, value: { text } })),
  );

/** A buffered response's body as JSON, as the Rust's `request` reads it. */
export const jsonOf = (sent: Sent<string>): Sent<Json> => ({ ...sent, body: parseBody(sent.body) });

export const isSuccess = (status: number): boolean => status >= 200 && status < 300;
