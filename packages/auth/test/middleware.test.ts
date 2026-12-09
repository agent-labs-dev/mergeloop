// Not in the Rust, whose `Caller` is an axum extractor: the middleware gives an endpoint its
// caller, or answers the refusal as the extractor's rejection did, before the endpoint runs.
import { describe, expect, it } from "@effect/vitest";
import { StoreError } from "@mergeloop/store/errors";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { Auth } from "../src/Auth.ts";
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

  it.effect("aFiveHundredLeavesItsReasonInTheLog", () => {
    const w = world({ github: () => [500, "", "{}"] });
    return w.run(
      Effect.gen(function* () {
        const failed = yield* through(bearer("ghp_y"));
        expect(failed.ran).toBe(false);
        expect(failed.res.status).toBe(500);
        expect(
          w.logs.some((l) => l.includes("level=ERROR") && l.includes("GET /rate_limit: 500")),
        ).toBe(true);
      }),
    );
  });

  it.effect("aFiveHundredOfTheTokenEndpointLeavesItsReasonInTheLog", () => {
    const w = world({
      sessions: (s) => ({
        ...s,
        takeLoginCode: () => Effect.fail(new StoreError({ message: "the store is down" })),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const reply = yield* auth.token(
          new URLSearchParams("grant_type=authorization_code&code=c&code_verifier=v"),
        );
        expect(reply).toMatchObject({ status: 500, body: "internal error" });
        expect(
          w.logs.some((l) => l.includes("level=ERROR") && l.includes("the store is down")),
        ).toBe(true);
      }),
    );
  });
});
