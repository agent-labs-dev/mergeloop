// Not in the Rust, whose `Caller` is an axum extractor: the middleware gives an endpoint its
// caller, or answers the refusal as the extractor's rejection did, before the endpoint runs.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { CallerMiddleware, CurrentCaller } from "../src/middleware.ts";
import { bearer, session, world } from "./support.ts";

const through = (headers: Record<string, string>) =>
  Effect.gen(function* () {
    const middleware = yield* CallerMiddleware;
    let ran = false;
    const endpoint = Effect.map(CurrentCaller, (c) => {
      ran = true;
      return HttpServerResponse.text(c._tag);
    });
    const res = yield* middleware(endpoint, {
      endpoint: undefined as never,
      group: undefined as never,
    }).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request("http://localhost:8080/api/w/1/lanes", { headers })),
      ),
      Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
      Effect.provideService(HttpRouter.RouteContext, { params: {}, route: undefined as never }),
      Effect.scoped,
    );
    return { res, ran };
  }).pipe(Effect.provide(Layer.fresh(CallerMiddleware.layer)));

describe("CallerMiddleware", () => {
  it.effect("anEndpointGetsItsCallerOrNeverRuns", () =>
    world().run(
      Effect.gen(function* () {
        yield* session("tok");
        const signed = yield* through(bearer("tok"));
        expect(signed.ran).toBe(true);
        expect(signed.res.status).toBe(200);
        const out = yield* through({});
        expect(out.ran).toBe(false);
        expect(out.res.status).toBe(401);
        expect(out.res.headers["content-type"]).toBe("text/plain; charset=utf-8");
        expect(
          out.res.body._tag === "Uint8Array" && new TextDecoder().decode(out.res.body.body),
        ).toBe("sign in first");
      }),
    ),
  );
});
