// A request reads the time once. The Rust's handlers each call `now()` as they go, so two reads in
// one request can straddle a second, an expiry or a day; here the request's first read fixes the
// wall clock for everything it runs: the caller's middleware, the auth flow, the handler, the
// stores. Sleeping and the monotonic clock still pass through, so timeouts and retries still wait.
//
// It is fixed where the route runs, not around the router: `HttpApiBuilder` runs each route under
// the context its group was built with, so a `Clock` that context holds (a test's, a runtime's)
// would stand over one a router middleware set. Inside, the innermost `Clock` wins.
import { CallerMiddleware } from "@mergeloop/auth";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** A clock whose wall time stands at `nowMs`; sleeps and monotonic time are `under`'s. */
export const fixedAt = (nowMs: number, under: Clock.Clock): Clock.Clock => {
  const nanos = BigInt(nowMs) * 1_000_000n;
  return {
    currentTimeMillisUnsafe: () => nowMs,
    currentTimeMillis: Effect.succeed(nowMs),
    currentTimeNanosUnsafe: () => nanos,
    currentTimeNanos: Effect.succeed(nanos),
    monotonicTimeNanosUnsafe: () => under.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: under.monotonicTimeNanos,
    sleep: (duration) => under.sleep(duration),
  };
};

/**
 * The instant the request is at, once its first `oneClock` read it. A context reference of its
 * own, not only the fixed `Clock`: `HttpApiBuilder` runs a route under its group's build
 * context, which may hold a `Clock` of its own (a test's) and stand it over the request's, but
 * holds no instant, so a nested `oneClock` still finds the request's.
 */
export const RequestInstant = Context.Reference<number | undefined>(
  "@mergeloop/handlers/RequestInstant",
  { defaultValue: () => undefined },
);

/**
 * `self`, with the wall clock read once, when the request's first `oneClock` starts, and fixed
 * there. Inside another, it keeps the outer's instant: nesting changes nothing.
 */
export const oneClock = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.service(RequestInstant), (held) =>
    Clock.clockWith((under) => {
      const now = held ?? under.currentTimeMillisUnsafe();
      return self.pipe(
        Effect.provideService(Clock.Clock, fixedAt(now, under)),
        Effect.provideService(RequestInstant, now),
      );
    }),
  );

/** Each of a port's handlers, run on one clock. */
export const onOneClock = <P extends object>(port: P): P =>
  Object.fromEntries(
    Object.entries(port).map(([name, handler]) => [
      name,
      (request: unknown) => oneClock((handler as (r: unknown) => Effect.Effect<unknown>)(request)),
    ]),
  ) as P;

/**
 * The caller's middleware, run on one clock with everything inside it: the body's checks and the
 * handler. So the session the caller was found by and the handler's writes share an instant.
 */
export const callerOnOneClock: Layer.Layer<CallerMiddleware, never, CallerMiddleware> =
  Layer.effect(
    CallerMiddleware,
    Effect.map(CallerMiddleware, (middleware) =>
      CallerMiddleware.of((effect, options) => oneClock(middleware(effect, options))),
    ),
  );
