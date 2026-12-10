import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Tokens } from "../src/auth/Tokens.ts";
import { Api } from "../src/http/Api.ts";
import { countRequests } from "../src/http/RequestCount.ts";

describe("rate limits with unreadable bodies", () => {
  for (const mode of ["text", "stream"] as const) {
    it.effect(`${mode}KeepsTheRateLimitWhenTheBodyIsLost`, () =>
      Effect.gen(function* () {
        let requests = 0;
        const client = HttpClient.make((request) =>
          Effect.sync(() => {
            requests++;
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.error(new Error("connection lost after the response headers"));
                  },
                }),
                { status: 429, headers: { "retry-after": "60" } },
              ),
            );
          }),
        );
        const layer = Api.layer.pipe(
          Layer.provide(Tokens.layerFixed(1, "token")),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        );
        const call = Api.use((api) =>
          mode === "text"
            ? Effect.asVoid(api.rest("GET", "/rate-limited"))
            : Effect.asVoid(api.stream("/rate-limited", Stream.runDrain)),
        );
        // A known rate limit is the answer even when no further request is affordable.
        const error = yield* Effect.flip(
          countRequests(call, { limit: 1 }).pipe(Effect.provide(layer)),
        );
        expect(error._tag).toBe("GitHubRateLimited");
        expect(requests).toBe(1);
      }),
    );
  }
});
