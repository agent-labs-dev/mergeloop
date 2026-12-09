// A request reads the time once. The Rust's handlers each call `now()` as they go, so two reads in
// one request can straddle a second, an expiry or a day; here the request's first read fixes the
// wall clock for everything it runs: the caller's middleware, the auth flows, the handler, the
// stores. Sleeping and the monotonic clock still pass through, so timeouts and retries still wait.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";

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

/** `self`, with the wall clock read once, when it starts, and fixed there. */
export const oneClock = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Clock.clockWith((under) =>
    Effect.provideService(self, Clock.Clock, fixedAt(under.currentTimeMillisUnsafe(), under)),
  );

/** `oneClock` on every request the router serves: what a Worker merges into its app. */
export const OneClockPerRequest = HttpRouter.middleware(oneClock, { global: true });
