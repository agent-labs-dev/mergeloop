// `/api/v1`'s allowance: the Rust's `Budgets` of `crates/web/src/v1.rs`, over `Limiter`'s `v1`.
// Each call a caller makes takes one, keyed by who the caller's check found them to be (`callerKey`:
// a signed-in user's GitHub id, a GitHub token's keyed digest), never by a header the caller sets:
// a request no check takes is refused before it and counts nowhere. Past it: 429, `Rate limit used
// up. Try again after `retry-after` seconds.`, with `Retry-After`, as the Rust's.
//
// Where it differs from the Rust, on purpose:
// - 84 a minute, not 5,000 an hour: the same rate, without the Rust's hour-long burst, counted by
//   Cloudflare's binding in each location apart rather than in one server's memory.
// - A signed-in user is keyed by their GitHub user id, so their sessions share one allowance; the
//   Rust keys each session apart. A GitHub token is keyed by itself, as the Rust's, but by a digest
//   only this deployment can make; two tokens of one user are two callers here as there.
// - `x-ratelimit-limit` alone: the binding says only whether a call is within it, not how many are
//   left or when the window turns, so `x-ratelimit-remaining`, `-used` and `-reset` are not sent,
//   rather than sent wrong. `Retry-After` is the window, 60 seconds.
// - A call of the wrong shape (a path that does not parse, a missing query) is counted, and
//   answered 400 with the header, as every answer is; the Rust's extractors refuse it uncounted.
// - The limiter failing to count a call serves it, logged: this count fails open. A call that
//   needs the App's installation on a repo it does not know of lately asks the App, which takes
//   one of the caller's `lookups` first; that count fails closed, 503 (`appBudget.ts`).
// - `x-ratelimit-limit` goes on every answer, its own refusals too, as the Rust's: but on another
//   limit's refusal, which says its own.
import { isApiError, rejection, toResponse } from "@mergeloop/api/errors";
import { V1Budget } from "@mergeloop/api/routes";
import { AuthConfig, CurrentCaller, hash } from "@mergeloop/auth";
import { Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import { callerKey, Limiter, POLICIES, scoped, TOKEN_KEY_LABEL } from "./Limiter.ts";

/** The ETag of a JSON answer: its SHA-256's first 32 hex digits, quoted, as the Rust's `tagged`. */
const etagOf = (json: Uint8Array) =>
  Effect.map(hash(new TextDecoder().decode(json)), (h) => `"${h.slice(0, 32)}"`);

/** Whether `If-None-Match` names `etag`, or any: weak or strong, in a list. */
export const fresh = (ifNoneMatch: string | undefined, etag: string): boolean =>
  (ifNoneMatch ?? "")
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .some((t) => t === etag || t === "*");

/**
 * A 200's JSON with its ETag, and caches told to ask again each time; a 304 with the same headers
 * when the caller has it already. A refusal goes as it is.
 */
const taggedAnswer = (answer: HttpServerResponse.HttpServerResponse) =>
  Effect.gen(function* () {
    if (answer.status !== 200 || answer.body._tag !== "Uint8Array") return answer;
    const etag = yield* etagOf(answer.body.body);
    const cache = {
      etag,
      "cache-control": "private, no-cache",
      vary: "authorization, cookie",
    };
    const request = yield* HttpServerRequest.HttpServerRequest;
    return fresh(request.headers["if-none-match"], etag)
      ? HttpServerResponse.empty({ status: 304, headers: cache })
      : HttpServerResponse.setHeaders(answer, cache);
  });

/** What a caller past the allowance is told: the Rust's words. */
export const V1_LIMITED = "Rate limit used up. Try again after `retry-after` seconds.";

const LIMIT = String(POLICIES.v1.limit);

export const V1BudgetLive: Layer.Layer<V1Budget, never, Limiter | AuthConfig | Vault> =
  Layer.effect(
    V1Budget,
    Effect.gen(function* () {
      const limiter = yield* Limiter;
      const vault = yield* Vault;
      const { publicUrl } = yield* AuthConfig;
      return V1Budget.of((httpEffect, options) =>
        Effect.gen(function* () {
          const caller = yield* CurrentCaller;
          const took = yield* Effect.result(
            Effect.flatMap(
              callerKey(caller, (t) => vault.keyedDigest(TOKEN_KEY_LABEL, t)),
              (key) => limiter.take("v1", scoped(publicUrl, key)),
            ),
          );
          if (took._tag === "Failure") {
            yield* Effect.logWarning("the limiter could not count a v1 call: served").pipe(
              Effect.annotateLogs({ reason: took.failure.reason }),
            );
          } else if (!took.success) {
            return HttpServerResponse.text(V1_LIMITED, {
              status: 429,
              headers: {
                "retry-after": String(POLICIES.v1.periodSecs),
                "x-ratelimit-limit": LIMIT,
              },
            });
          }
          // On every answer, a refusal too, as the Rust writes its headers on each: a refusal is
          // answered here as `ApiErrors` would answer it, a request of the wrong shape (its path or
          // query) as it rejects one, an internal error's reason logged.
          const answer = yield* Effect.catch(httpEffect, (raw: unknown) => {
            const e = HttpApiError.HttpApiSchemaError.is(raw)
              ? rejection(raw, options.endpoint)
              : raw;
            if (!isApiError(e)) return Effect.fail(raw as never);
            return Effect.as(
              e._tag === "Internal"
                ? Effect.logError("internal error").pipe(Effect.annotateLogs({ error: e.message }))
                : Effect.void,
              toResponse(e),
            );
          });
          const tagged = yield* taggedAnswer(answer);
          // A 429 here is another limit's, as the caller's `lookups` (`appBudget.ts`), whose text
          // says which: this allowance's limit is not said on it.
          if (tagged.status === 429) return tagged;
          return HttpServerResponse.setHeader(tagged, "x-ratelimit-limit", LIMIT);
        }),
      );
    }),
  );
