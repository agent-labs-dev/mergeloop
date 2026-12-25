// The `Caller` extractor of `crates/web/src/auth.rs` as an `HttpApiMiddleware`: an endpoint under
// it reads `CurrentCaller`; a request without one is answered with the Rust's refusal, as plain
// text, before the endpoint runs.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { Auth } from "./Auth.ts";
import type { Caller } from "./caller.ts";
import { refusalReply, toResponse } from "./http.ts";

/** The caller of the request an endpoint serves. */
export class CurrentCaller extends Context.Service<CurrentCaller, Caller>()(
  "@mergeloop/auth/CurrentCaller",
) {}

export class CallerMiddleware extends HttpApiMiddleware.Service<
  CallerMiddleware,
  { provides: CurrentCaller }
>()("@mergeloop/auth/CallerMiddleware") {
  static readonly layer: Layer.Layer<CallerMiddleware, never, Auth> = Layer.effect(
    CallerMiddleware,
    Effect.map(Auth, (auth) =>
      CallerMiddleware.of((endpoint) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const caller = yield* Effect.result(auth.caller(request.headers));
          if (Result.isFailure(caller)) {
            return toResponse(yield* refusalReply(caller.failure, yield* Clock.currentTimeMillis));
          }
          return yield* Effect.provideService(endpoint, CurrentCaller, caller.success);
        }),
      ),
    ),
  );
}
