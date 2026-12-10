// The typed client the dashboard will use, derived from `RoutesApi`: it calls each route as the
// dashboard's `fetch` does, reads the Rust's JSON as the route's view, and a refusal's plain text
// as its class, its text the message the user reads.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  BadRequest,
  Conflict,
  isFormContentType,
  isJsonContentType,
  NotFound,
  rejection,
  statusOfError,
  textOf,
  toResponse,
  Unavailable,
  withStatus,
} from "../src/Errors.ts";
import { client } from "../src/Routes.ts";
import { OutOfRange } from "../src/Wire.ts";

/** The server: each request kept, as its method, URL with its query, and body. */
const serving = (answer: (url: URL, init: RequestInit) => Response) => {
  const seen: Array<{ method: string; url: string; body: string | undefined }> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const body =
          request.body._tag === "Uint8Array"
            ? new TextDecoder().decode(request.body.body)
            : undefined;
        const query = new URLSearchParams(request.urlParams.params as Array<[string, string]>);
        const url = query.size === 0 ? request.url : `${request.url}?${query}`;
        seen.push({ method: request.method, url, body });
        return HttpClientResponse.fromWeb(request, answer(new URL(request.url), {}));
      }),
    ),
  );
  return { seen, layer };
};

describe("refusals", () => {
  it("eachStatusIsItsClassAndBack", () => {
    for (const status of [400, 401, 403, 404, 405, 409, 415, 422, 429, 500, 501, 502, 503]) {
      expect(statusOfError(withStatus(status, "m")), String(status)).toBe(status);
    }
    expect(withStatus(429, "m")._tag).toBe("TooManyRequests");
    expect(withStatus(502, "m")._tag).toBe("BadGateway");
  });

  it("aContentTypeIsWhatMimeParses", () => {
    const json = (t: string) => isJsonContentType(t);
    expect(json("application/json")).toBe(true);
    expect(json("Application/JSON")).toBe(true);
    expect(json("application/vnd.api+json")).toBe(true);
    expect(json("application/x+y+json")).toBe(true);
    expect(json('application/json; charset=utf-8; q="a b"')).toBe(true);
    expect(json("application/json;charset=utf-8")).toBe(true);
    expect(json(" application/json")).toBe(false);
    expect(json("application/json ")).toBe(false);
    expect(json("application/json ; charset=utf-8")).toBe(false);
    expect(json("application/json; charset")).toBe(false);
    expect(json('application/json; q="a')).toBe(false);
    expect(json("application/+json")).toBe(false);
    expect(json("application/x-json")).toBe(false);
    expect(json("text/x+json")).toBe(false);
    expect(json("application/")).toBe(false);
    expect(json("/json")).toBe(false);
    expect(json("application")).toBe(false);
    expect(isFormContentType("application/x-www-form-urlencoded; charset=utf-8")).toBe(true);
    expect(isFormContentType("application/x-www-form-urlencodedX")).toBe(true);
    expect(isFormContentType("Application/x-www-form-urlencoded")).toBe(false);
    expect(isFormContentType(" application/x-www-form-urlencoded")).toBe(false);
  });

  it("aRejectionOfNoKindAxumHasIsAnInternalError", () => {
    const cause = Effect.runSync(Effect.flip(Schema.decodeUnknownEffect(Schema.String)(1)));
    const e = rejection(
      new HttpApiError.HttpApiSchemaError({ kind: "Headers", cause }),
      HttpApiEndpoint.get("x", "/x") as unknown as HttpApiEndpoint.Top,
    );
    expect([e._tag, statusOfError(e), textOf(e)]).toEqual(["Internal", 500, "internal error"]);
  });

  it("aRateLimitSaysWholeSecondsAndAtLeastOne", () => {
    const at = (retryAfterSecs: number | undefined) =>
      toResponse(new Unavailable({ message: "m", retryAfterSecs })).headers["retry-after"];
    expect(at(0)).toBe("1");
    expect(at(0.4)).toBe("1");
    expect(at(41.9)).toBe("41");
    expect(at(undefined)).toBeUndefined();
  });
});

describe("the typed client", () => {
  it.effect("aRouteIsAMethodThatReadsTheRustsJson", () => {
    const s = serving(
      () =>
        new Response('[{"repo":"o/r","trunk":"main","entries":[],"batch":null}]', {
          headers: { "content-type": "application/json" },
        }),
    );
    return Effect.gen(function* () {
      const api = yield* client("http://localhost:8080");
      const lanes = yield* api.queue.lanes({ params: { id: 1 }, query: { repo: "o/r" } });
      expect(lanes).toEqual([{ repo: "o/r", trunk: "main", entries: [], batch: null }]);
      expect(s.seen).toEqual([
        { method: "GET", url: "http://localhost:8080/api/w/1/lanes?repo=o%2Fr", body: undefined },
      ]);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("aNumberPastWhatJavaScriptHoldsGoesAsItsDigits", () => {
    const s = serving(
      () => new Response("[]", { headers: { "content-type": "application/json" } }),
    );
    return Effect.gen(function* () {
      const api = yield* client("http://localhost:8080");
      yield* api.queue.lanes({
        params: { id: new OutOfRange({ digits: "18446744073709551615" }) },
        query: {},
      });
      expect(s.seen[0]?.url).toBe("http://localhost:8080/api/w/18446744073709551615/lanes");
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("aBodyGoesAsTheRustReadsIt", () => {
    const s = serving(
      () =>
        new Response(
          '{"id":3,"repo":"o/r","issue":1,"title":"t","status":"claimed","holder":"ana","claim":11,"stage":"building","heard_secs":0,"pr":null,"reason":null}',
          { headers: { "content-type": "application/json" } },
        ),
    );
    return Effect.gen(function* () {
      const api = yield* client("http://localhost:8080");
      const b = yield* api.builds.heartbeatBuild({
        params: { id: 1, build: 3 },
        payload: { claim: 11, stage: "building" },
      });
      expect(b.status).toBe("claimed");
      expect(s.seen[0]?.body).toBe('{"claim":11,"stage":"building"}');
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("aRefusalIsReadAsItsClassWithTheUsersText", () => {
    const answers = [
      new Response("no such workspace", { status: 404 }),
      new Response("days must be from 1 to 365", { status: 400 }),
      new Response("You no longer hold build 3.", { status: 409 }),
      new Response("GitHub's rate limit is used up.", {
        status: 503,
        headers: { "retry-after": "30" },
      }),
    ];
    const s = serving(() => answers.shift() as Response);
    return Effect.gen(function* () {
      const api = yield* client("http://localhost:8080");
      const flip = <A, E>(e: Effect.Effect<A, E>) => Effect.flip(e);
      const repos = yield* flip(api.repos.repos({ params: { id: 2 } }));
      expect(repos).toBeInstanceOf(NotFound);
      expect((repos as NotFound).message).toBe("no such workspace");
      const history = yield* flip(api.queue.history({ params: { id: 1 }, query: { days: 400 } }));
      expect(history).toBeInstanceOf(BadRequest);
      const lost = yield* flip(
        api.builds.getBuildTask({ params: { id: 1, build: 3 }, query: { claim: 11 } }),
      );
      expect(lost).toBeInstanceOf(Conflict);
      const limited = yield* flip(api.settings.settings({ params: { id: 1 } }));
      expect(limited).toBeInstanceOf(Unavailable);
      expect((limited as Unavailable).message).toBe("GitHub's rate limit is used up.");
    }).pipe(Effect.provide(s.layer));
  });
});
