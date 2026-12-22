// A dev stack's sandbox must preserve a result answered by the runner at start.
import { expect, it } from "@effect/vitest";
import { type SandboxJob, SandboxNotYet } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { forwardedSandbox } from "../src/DevSeams.ts";
import { decode, encode } from "../src/DevWire.ts";

it.effect("a forwarded sandbox returns a job's immediate answer", () => {
  const result = { kind: "error", reason: "no agent key", agentUnavailable: null } as const;
  const client = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ ok: encode(result) }), {
          headers: { "content-type": "application/json" },
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const sandbox = yield* forwardedSandbox("https://fakes.test");
    expect(yield* sandbox.start({ id: "j1" } as SandboxJob)).toEqual(result);
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
});

it("a sandbox's not-yet answer crosses the dev wire", () => {
  const error = new SandboxNotYet({ reason: "the runner has yet to accept" });
  const decoded = decode(JSON.parse(JSON.stringify(encode(error))));
  expect(decoded).toBeInstanceOf(SandboxNotYet);
  expect(decoded).toEqual(error);
});

it.effect(
  "a forwarded sandbox forwards each start as it is, and counts nothing on this side",
  () => {
    const forwarded: Array<string> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        forwarded.push("start");
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ ok: encode(undefined) }), {
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    // The test's sandbox, where the run is asked, counts it: none is asked of billing here.
    return Effect.gen(function* () {
      const sandbox = yield* forwardedSandbox("https://fakes.test");
      const layer = { number: 1 } as SandboxJob["layers"][number];
      yield* sandbox.start({ id: "j1", task: "fix", layers: [layer] } as unknown as SandboxJob);
      expect(forwarded).toEqual(["start"]);
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  },
);
