// One clock a request, at its seams: the caller's middleware and the route it guards share an
// instant, and a port's handlers each read the time once.
import { describe, it } from "@effect/vitest";
import { CallerMiddleware, deadline } from "@mergeloop/auth";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { callerOnOneClock, oneClock, onOneClock } from "../src/index.ts";
import { TOKENS } from "./routes.ts";
import { app, session, T0, toolCall } from "./support.ts";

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

describe("a request through MCP", () => {
  it.effect("reads one instant for the bearer's check and the route's", () => {
    const nows: Array<number> = [];
    let clock: TestClock.TestClock | undefined;
    const a = app({
      // Each read of the session notes the instant it is asked at; time passes after each.
      sessions: (s) => ({
        ...s,
        session: (h, now) =>
          Effect.andThen(
            Effect.sync(() => nows.push(now)),
            Effect.andThen(clock?.adjust("1 minute") ?? Effect.void, s.session(h, now)),
          ),
      }),
    });
    return a.run(
      Effect.gen(function* () {
        clock = yield* testClock;
        yield* session(TOKENS.user);
        nows.length = 0;
        const res = yield* a.fetch(toolCall("get_settings", { workspace: 1 }, TOKENS.user));
        expect(JSON.parse(res.text).result.isError).toBe(false);
        expect(nows.length).toBeGreaterThanOrEqual(2);
        expect(new Set(nows)).toEqual(new Set([T0]));
      }),
    );
  });
});

describe("a deadline under oneClock", () => {
  it.effect("fires on elapsed time, though the request's instant stands", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        oneClock(
          Effect.gen(function* () {
            const bound = yield* deadline(5_000);
            yield* bound.within(Effect.sleep("4 seconds"));
            const second = yield* Effect.result(bound.within(Effect.sleep("4 seconds")));
            return [second._tag, yield* Clock.currentTimeMillis] as const;
          }),
        ),
      );
      const start = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust("9 seconds");
      expect(yield* Fiber.join(fiber)).toEqual(["Failure", start]);
    }),
  );
});
