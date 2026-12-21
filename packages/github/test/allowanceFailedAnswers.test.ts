// What GitHub says of the allowance is heard from every answer to the installation's token, as
// each arrives: one the transport retries past, or a limit it fails the call with.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { Tokens } from "../src/auth/Tokens.ts";
import { isFloored } from "../src/errors.ts";
import { AllowanceFloor, forget, reading } from "../src/http/Allowance.ts";
import { Api } from "../src/http/Api.ts";
import { appLayer } from "./support/app.ts";
import { answeredBy, INSTALLATION_TOKEN } from "./support/fake.ts";

const headers = (pool: string, remaining: number) =>
  `x-ratelimit-resource: ${pool}\r\nx-ratelimit-remaining: ${remaining}\r\nx-ratelimit-limit: 5000\r\nx-ratelimit-reset: 3600\r\n`;

describe("allowance headers on failed answers", () => {
  it.effect("keeps the rate-limit reading after refreshing a refused token", () =>
    Effect.gen(function* () {
      const id = 8_000_003;
      forget(id);
      let attempts = 0;
      const fake = answeredBy((call) => {
        if (call.path.endsWith("/access_tokens")) return [201, "", '{"token":"ghs_fresh"}'];
        return ++attempts === 1
          ? [401, "", '{"message":"Bad credentials"}']
          : [403, headers("core", 0), '{"message":"API rate limit exceeded"}'];
      });
      const layer = Api.layer.pipe(
        Layer.provide(Tokens.layerMemory(id).pipe(Layer.provide(appLayer(fake.http)))),
        Layer.provide(fake.http),
      );
      const call = Api.use((api) => api.request("GET", "/repos/o/r"));
      const exhausted = yield* Effect.result(call.pipe(Effect.provide(layer)));
      expect(exhausted).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "GitHubRateLimited" },
      });
      const sent = fake.calls.length;
      const next = yield* Effect.result(
        call.pipe(Effect.provideService(AllowanceFloor, true), Effect.provide(layer)),
      );
      expect(fake.calls).toHaveLength(sent);
      expect(next._tag === "Failure" && isFloored(next.failure)).toBe(true);
      forget(id);
    }),
  );

  it.effect("keeps a low reading from a retried answer when the final answer omits headers", () =>
    Effect.gen(function* () {
      const id = 8_000_002;
      forget(id);
      const fake = answeredBy(() =>
        fake.calls.length === 1 ? [502, headers("core", 100), "bad gateway"] : [200, "", "{}"],
      );
      const layer = Api.layer.pipe(
        Layer.provide(Tokens.layerFixed(id, INSTALLATION_TOKEN)),
        Layer.provide(fake.http),
      );
      const call = Api.use((api) => api.request("GET", "/repos/o/r"));
      const fiber = yield* Effect.forkChild(call.pipe(Effect.provide(layer)));
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);
      expect(fake.calls).toHaveLength(2);
      const next = yield* Effect.result(
        call.pipe(Effect.provideService(AllowanceFloor, true), Effect.provide(layer)),
      );
      expect(fake.calls).toHaveLength(2);
      expect(next._tag === "Failure" && isFloored(next.failure)).toBe(true);
      forget(id);
    }),
  );

  it.effect("keeps the last answer's reading where the retries end in one that says it", () =>
    Effect.gen(function* () {
      const id = 8_000_004;
      forget(id);
      const fake = answeredBy(() =>
        fake.calls.length === 1
          ? [502, headers("core", 100), "bad gateway"]
          : [200, headers("core", 3_000), "{}"],
      );
      const layer = Api.layer.pipe(
        Layer.provide(Tokens.layerFixed(id, INSTALLATION_TOKEN)),
        Layer.provide(fake.http),
      );
      const call = Api.use((api) => api.request("GET", "/repos/o/r"));
      const fiber = yield* Effect.forkChild(call.pipe(Effect.provide(layer)));
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);
      expect(fake.calls).toHaveLength(2);
      expect(reading(id, "core", 0)?.remaining).toBe(3_000);
      // Above the floor: the next floored request goes.
      yield* call.pipe(Effect.provideService(AllowanceFloor, true), Effect.provide(layer));
      expect(fake.calls).toHaveLength(3);
      forget(id);
    }),
  );

  for (const kind of ["rest", "graphql", "stream"] as const) {
    it.effect(`floors the next ${kind} request after an unfloored call exhausts its pool`, () =>
      Effect.gen(function* () {
        const id = 8_000_001;
        forget(id);
        const pool = kind === "graphql" ? "graphql" : "core";
        const fake = answeredBy(() =>
          kind === "graphql"
            ? [
                200,
                headers(pool, 0),
                '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}',
              ]
            : [403, headers(pool, 0), '{"message":"API rate limit exceeded"}'],
        );
        const layer = Api.layer.pipe(
          Layer.provide(Tokens.layerFixed(id, INSTALLATION_TOKEN)),
          Layer.provide(fake.http),
        );
        const call = Api.use((api) => {
          if (kind === "graphql")
            return Effect.asVoid(api.graphql("viewer", "query { viewer { login } }", {}));
          if (kind === "stream")
            return Effect.asVoid(api.stream("/repos/o/r/logs", () => Effect.succeed(1)));
          return Effect.asVoid(api.request("GET", "/repos/o/r"));
        });
        // The queue's unfloored call must keep its rate-limit failure.
        const exhausted = yield* Effect.result(call.pipe(Effect.provide(layer)));
        expect(exhausted).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "GitHubRateLimited" },
        });
        // A later replies call should use that answer's headers without sending anything.
        const next = yield* Effect.result(
          call.pipe(Effect.provideService(AllowanceFloor, true), Effect.provide(layer)),
        );
        expect(fake.calls).toHaveLength(1);
        expect(next._tag === "Failure" && isFloored(next.failure)).toBe(true);
        forget(id);
      }),
    );
  }
});
