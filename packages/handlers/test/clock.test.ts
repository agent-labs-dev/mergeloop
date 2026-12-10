// One clock a request, at its seams: the caller's middleware and the route it guards share an
// instant, and a port's handlers each read the time once.
import { describe, it } from "@effect/vitest";
import { CallerMiddleware } from "@mergeloop/auth";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { callerOnOneClock, oneClock, onOneClock } from "../src/index.ts";

const testClock = Effect.withFiber((f) =>
  Effect.succeed(f.getRef(Clock.Clock) as TestClock.TestClock),
);

describe("oneClock", () => {
  it.effect("fixes the wall clock where it starts, and lets sleeps pass", () =>
    Effect.gen(function* () {
      const clock = yield* testClock;
      yield* TestClock.setTime(1_000);
      const read = yield* oneClock(
        Effect.gen(function* () {
          const first = yield* Clock.currentTimeMillis;
          yield* clock.adjust(5_000);
          return [first, yield* Clock.currentTimeMillis, Clock.currentTimeMillis] as const;
        }),
      );
      expect([read[0], read[1]]).toEqual([1_000, 1_000]);
      expect(yield* Clock.currentTimeMillis).toBe(6_000);
    }),
  );

  it.effect("a port's handlers each run on a clock of their own call", () =>
    Effect.gen(function* () {
      const clock = yield* testClock;
      yield* TestClock.setTime(1_000);
      const port = onOneClock({
        twice: (_: unknown) =>
          Effect.gen(function* () {
            const a = yield* Clock.currentTimeMillis;
            yield* clock.adjust(10);
            return [a, yield* Clock.currentTimeMillis];
          }),
      });
      expect(yield* port.twice(undefined)).toEqual([1_000, 1_000]);
      expect(yield* port.twice(undefined)).toEqual([1_010, 1_010]);
    }),
  );
});

describe("callerOnOneClock", () => {
  it.effect("the caller's check and the route it guards read one instant", () =>
    Effect.gen(function* () {
      const clock = yield* testClock;
      yield* TestClock.setTime(1_000);
      const seen: Array<number> = [];
      // A caller's check that reads the time, then time passes before the route runs.
      const reading = Layer.succeed(
        CallerMiddleware,
        CallerMiddleware.of((effect) =>
          Effect.gen(function* () {
            seen.push(yield* Clock.currentTimeMillis);
            yield* clock.adjust(60_000);
            return yield* effect as Effect.Effect<HttpServerResponse.HttpServerResponse>;
          }),
        ),
      );
      const middleware = yield* Effect.provide(
        Effect.service(CallerMiddleware),
        callerOnOneClock.pipe(Layer.provide(reading)),
      );
      const route = Effect.map(Clock.currentTimeMillis, (now) => {
        seen.push(now);
        return HttpServerResponse.empty();
      });
      yield* (middleware as unknown as (e: unknown, o: unknown) => Effect.Effect<unknown>)(
        route,
        {},
      );
      expect(seen).toEqual([1_000, 1_000]);
    }),
  );
});
