import { expect, it } from "@effect/vitest";
import { client } from "@mergeloop/api/routes";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { app, session } from "./support.ts";

// The typed client has one way to claim with nothing to say: `{}`. An absent payload written as
// JSON `null` would be refused, as the Rust refuses it, so the client's type does not offer one.
it.effect("the typed client's empty claim reaches the claim handler", () => {
  const a = app();
  const requests: Array<Request> = [];
  const transport = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        requests.push(yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie));
        return HttpClientResponse.fromWeb(
          request,
          new Response("null", { headers: { "content-type": "application/json" } }),
        );
      }),
    ),
  );
  return a.run(
    Effect.gen(function* () {
      yield* session("tok");
      yield* Effect.gen(function* () {
        const api = yield* client("http://localhost:8080");
        yield* api.builds.claimBuild({ params: { id: 1 }, payload: {} });
      }).pipe(Effect.provide(transport));
      expect(requests).toHaveLength(1);
      const request = requests[0];
      if (request === undefined) throw new Error("no client request");
      request.headers.set("authorization", "Bearer tok");
      const response = yield* a.fetch(request);
      expect(response.status, response.text).toBe(200);
      expect(a.calls.map((call) => call.endpoint)).toEqual(["claimBuild"]);
    }),
  );
});
