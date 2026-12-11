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
// - The limiter failing serves the call, logged: it fails open (`Limiter.ts`).
// - `x-ratelimit-limit` goes on every answer, its refusals too, as the Rust's.
import { isApiError, rejection, toResponse } from "@mergeloop/api/errors";
import { V1Budget } from "@mergeloop/api/routes";
import { AuthConfig, CurrentCaller } from "@mergeloop/auth";
import { Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import { callerKey, Limiter, POLICIES, scoped, TOKEN_KEY_LABEL } from "./Limiter.ts";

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
          return HttpServerResponse.setHeader(answer, "x-ratelimit-limit", LIMIT);
        }),
      );
    }),
  );
