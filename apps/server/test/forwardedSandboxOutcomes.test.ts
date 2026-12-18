// A dev stack's sandbox must preserve a result answered by the runner at start.
import { expect, it } from "@effect/vitest";
import { BillingUnavailable, type SandboxJob, SandboxNotYet } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
    expect(yield* sandbox.start({ id: "j1" } as SandboxJob, Effect.void)).toEqual(result);
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
});

it("a sandbox's not-yet answer crosses the dev wire", () => {
  const error = new SandboxNotYet({ reason: "the runner has yet to accept" });
  const decoded = decode(JSON.parse(JSON.stringify(encode(error))));
  expect(decoded).toBeInstanceOf(SandboxNotYet);
  expect(decoded).toEqual(error);
});

it.effect(
  "a forwarded sandbox counts a job before it forwards it, and never a re-check that is only its commit",
  () => {
    const order: Array<string> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        order.push("forwarded");
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ ok: encode(undefined) }), {
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    const counted = Effect.sync(() => void order.push("counted"));
    const layer = { number: 1 } as SandboxJob["layers"][number];
    return Effect.gen(function* () {
      const sandbox = yield* forwardedSandbox("https://fakes.test");
      yield* sandbox.start(
        { id: "j1", task: "fix", layers: [layer] } as unknown as SandboxJob,
        counted,
      );
      expect(order).toEqual(["counted", "forwarded"]);
      order.length = 0;
      const recheck = {
        id: "j2",
        task: "recheck",
        layer: 0,
        layers: [layer],
      } as unknown as SandboxJob;
      yield* sandbox.start(recheck, counted);
      expect(order).toEqual(["forwarded"]);
      // A stack's lower layer's re-check restacks the layers above: a run, counted.
      order.length = 0;
      const lower = { ...recheck, id: "j3", layers: [layer, { number: 2 }] } as SandboxJob;
      yield* sandbox.start(lower, counted);
      expect(order).toEqual(["counted", "forwarded"]);
      // Its top layer's is only its commit.
      order.length = 0;
      yield* sandbox.start({ ...lower, id: "j4", layer: 1 } as SandboxJob, counted);
      expect(order).toEqual(["forwarded"]);
      // A count that fails forwards nothing, and fails the start with it.
      order.length = 0;
      const down = Effect.fail(new BillingUnavailable({ reason: "the plan's store is down" }));
      const exit = yield* Effect.exit(
        sandbox.start({ id: "j5", task: "fix", layers: [layer] } as unknown as SandboxJob, down),
      );
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("BillingUnavailable");
      expect(order).toEqual([]);
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  },
);
