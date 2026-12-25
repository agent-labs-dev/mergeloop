// What a handler sees of its request. Over HTTP, the client's: for every route that takes a body,
// the method, URL, original URL, headers, address and protocol the client sent, though the body
// check changed what the decoder reads. In a tool call, the mark that says it is one (`ToolCall`,
// in context, where no client can set it), no client's address, and as its URL the one the
// arguments make, for display, never routed.
//
// Not changed here, only written down: over HTTP the platform normalises dot segments before
// routing, so `PUT /api/w/1/repos/./r/config` reaches another of the caller's own routes; the
// Rust's router does not normalise. It is the caller's own request, with the caller's own rights.
import { describe, expect, it } from "@effect/vitest";
import { notImplementedPort, ReposHandlers } from "@mergeloop/api/handlers";
import { RoutesApi } from "@mergeloop/api/routes";
import * as Effect from "effect/Effect";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { read } from "../../api/test/rust.ts";
import { app, session, toolCall } from "./support.ts";

interface Fixture {
  readonly route: string;
  readonly part: string;
  readonly json: string;
  readonly error?: string;
  readonly variant?: string;
}

/** A body of each route that the Rust reads: from the fixtures `bodies.py` writes. */
const BODY: ReadonlyMap<string, Fixture> = new Map(
  read("packages/api/test/fixtures/bodies.rust.jsonl")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Fixture)
    .filter((f) => (f.part === "payload" || f.part === "form") && !f.error && !f.variant)
    .reverse()
    .map((f) => [f.route, f]),
);

const ENDPOINTS = Object.values(RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>)
  .flatMap((g) => Object.values(g.endpoints))
  .filter((e) => e.method !== "GET" && e.payload.size > 0);

describe("over HTTP, a handler sees the client's request", () => {
  it.effect("forEveryRouteThatTakesABody", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        expect(ENDPOINTS.length).toBeGreaterThan(15);
        for (const e of ENDPOINTS) {
          const route = `${e.method} ${e.path}`;
          const fixture = BODY.get(route);
          if (fixture === undefined) throw new Error(`no body for ${route}`);
          const path = e.path
            .replace(":id", "1")
            .replace(":owner/:name", "o/r")
            .replace(/:(\w+)/g, "7");
          const contentType =
            fixture.part === "form" ? "application/x-www-form-urlencoded" : "application/json";
          a.calls.length = 0;
          const res = yield* a.fetch(
            new Request(`https://mergeloop.test${path}?trace=1`, {
              method: e.method,
              headers: {
                authorization: "Bearer tok",
                "content-type": contentType,
                "x-request-id": "r-1",
              },
              body: fixture.json,
            }),
            (r) => r.modify({ remoteAddress: Option.some("203.0.113.9"), protocol: "https" }),
          );
          expect(res.status, `${route}: ${res.text}`).toBe(200);
          const seen = a.calls[0]?.seen;
          expect(seen, route).toEqual({
            method: e.method,
            url: `${path}?trace=1`,
            originalUrl: `https://mergeloop.test${path}?trace=1`,
            headers: expect.objectContaining({
              "x-request-id": "r-1",
              authorization: "Bearer tok",
              "content-type": contentType,
            }),
            remoteAddress: Option.some("203.0.113.9"),
            protocol: "https",
          });
          expect(a.calls[0]?.toolCall, route).toEqual(Option.none());
        }
      }),
    );
  });

  it.effect("aJsonSuffixReachesTheHandlerAsTheClientSentIt", () => {
    // The decoder is handed JSON's content type; the handler reads the rest as it was sent.
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const res = yield* a.fetch(
          new Request("http://localhost:8080/api/w/1/repos/o/r", {
            method: "PUT",
            headers: { authorization: "Bearer tok", "content-type": "application/vnd.x+json" },
            body: "{}",
          }),
          (r) => r.modify({ remoteAddress: Option.some("198.51.100.4") }),
        );
        expect(res.status).toBe(200);
        expect(a.calls[0]?.seen.remoteAddress).toEqual(Option.some("198.51.100.4"));
        expect(a.calls[0]?.seen.url).toBe("/api/w/1/repos/o/r");
      }),
    );
  });
});

describe("in a tool call, a handler sees it is one", () => {
  it.effect("markedWithTheToolAndTheUrlItsArgumentsMake", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const res = yield* a.fetch(toolCall("free_seat", { workspace: 1, login: "a/b.. c" }));
        expect(JSON.parse(res.text).result.isError).toBe(false);
        const call = a.calls[0];
        const url = "/api/w/1/billing/seats/a%2Fb%2E%2E%20c";
        expect(call?.toolCall).toEqual(Option.some({ tool: "free_seat", url }));
        expect(call?.seen.url).toBe(url);
        expect(call?.seen.remoteAddress).toEqual(Option.none());
        expect(call?.params).toEqual({ id: 1, login: "a/b.. c" });
      }),
    );
  });

  it.effect("aGetsDisplayUrlCarriesItsQueryAndItHasNoBody", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* a.fetch(toolCall("list_events", { workspace: 1, repo: "o/r", pr: 7 }));
        const call = a.calls[0];
        expect(call?.toolCall).toEqual(
          Option.some({ tool: "list_events", url: "/api/w/1/events?pr=7&repo=o%2Fr" }),
        );
        expect(call?.rawBody).toBe("");
        // A GET carries no body, so says no content type.
        expect(call?.seen.headers["content-type"]).toBeUndefined();
        expect(call?.seen.method).toBe("GET");
      }),
    );
  });

  it.effect("aHandlerThatDiesIsA500ToolErrorNotADeadServer", () => {
    const a = app({
      ports: {
        repos: Layer.succeed(ReposHandlers, {
          ...notImplementedPort("repos"),
          repos: () => Effect.die("boom"),
        }) as Layer.Layer<never>,
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const res = yield* a.fetch(toolCall("list_repos", { workspace: 1 }));
        expect(res.status).toBe(200);
        const r = JSON.parse(res.text).result;
        expect([r.isError, r._meta.status]).toEqual([true, 500]);
      }),
    );
  });
});
