// The limiter alone (`Limiter.ts`): its windows on the clock, a binding failing in every way it
// can, and the keys.
import { describe, expect, it } from "@effect/vitest";
import type { Caller } from "@mergeloop/auth";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import {
  type BindingCall,
  callerKey,
  Limiter,
  POLICIES,
  type Policy,
  scoped,
  TAKE_MS,
} from "../src/index.ts";

/** A limiter whose every policy's binding is `call`. */
const on = (call: BindingCall) =>
  Effect.provide(
    Limiter,
    Limiter.fromBindings({ writes: call, polls: call, v1: call } as Record<Policy, BindingCall>),
  );

/** What `take` came to: allowed, refused, or down with its reason. */
const taken = (call: BindingCall) =>
  Effect.gen(function* () {
    const limiter = yield* on(call);
    const r = yield* Effect.result(limiter.take("writes", "k"));
    return Result.isSuccess(r) ? r.success : r.failure.reason;
  });

describe("the limiter", () => {
  it("the allowances: writes that call a shared service, a sign-in's polls, v1 at the Rust's rate, the App's credential", () => {
    expect(POLICIES).toEqual({
      writes: { limit: 10, periodSecs: 60 },
      polls: { limit: 60, periodSecs: 60 },
      v1: { limit: 84, periodSecs: 60 },
      app: { limit: 30, periodSecs: 60 },
      lookups: { limit: 10, periodSecs: 60 },
      signIns: { limit: 10, periodSecs: 60 },
    });
    // A caller who has shown no right yet is bounded most tightly.
    expect(POLICIES.lookups.limit).toBeLessThan(POLICIES.app.limit);
    // 84 a minute is at least the Rust's 5,000 an hour.
    expect(POLICIES.v1.limit * 60).toBeGreaterThanOrEqual(5000);
  });

  it.effect("in memory: each key its own allowance, a whole window at a time", () =>
    Effect.gen(function* () {
      const limiter = yield* Effect.provide(Limiter, Limiter.memory());
      const run = (policy: Policy, key: string, n: number) =>
        Effect.forEach(Array.from({ length: n }), () => limiter.take(policy, key));
      expect((yield* run("writes", "a", 11)).filter((x) => x).length).toBe(10);
      expect(yield* limiter.take("writes", "a")).toBe(false);
      // Another key, another policy: untouched.
      expect(yield* limiter.take("writes", "b")).toBe(true);
      expect(yield* limiter.take("v1", "a")).toBe(true);
      // 59 seconds on: the same window, still spent.
      yield* TestClock.adjust("59 seconds");
      expect(yield* limiter.take("writes", "a")).toBe(false);
      // The next: whole again.
      yield* TestClock.adjust("1 second");
      expect(yield* limiter.take("writes", "a")).toBe(true);
    }),
  );

  it.effect("on bindings: the documented answer counts, and nothing else does", () =>
    Effect.gen(function* () {
      expect(yield* taken(() => Effect.succeed({ success: true }))).toBe(true);
      // The binding counts the key with its policy named.
      const seen: Array<string> = [];
      yield* taken((key) => Effect.sync(() => seen.push(key)).pipe(Effect.as({ success: true })));
      expect(seen).toEqual(["writes|k"]);
      expect(yield* taken(() => Effect.succeed({ success: false }))).toBe(false);
      // Every way a binding can fail is the limiter down, its reason saying which.
      expect(yield* taken(() => Effect.fail(new Error("gone")))).toBe("writes: failed");
      expect(yield* taken(() => Effect.die(new Error("defect")))).toBe("writes: failed");
      expect(yield* taken(() => Effect.interrupt)).toBe("writes: failed");
      expect(
        yield* taken(() => {
          throw new Error("thrown before an Effect");
        }),
      ).toBe("writes: failed");
      expect(
        yield* taken(() =>
          Effect.sync(() => {
            throw new Error("thrown inside");
          }),
        ),
      ).toBe("writes: failed");
      expect(yield* taken(() => Effect.succeed(null))).toBe("writes: answered null");
      expect(yield* taken(() => Effect.succeed(undefined))).toBe("writes: answered undefined");
      expect(yield* taken(() => Effect.succeed({}))).toBe("writes: answered object");
      expect(yield* taken(() => Effect.succeed({ success: "false" }))).toBe(
        "writes: answered object",
      );
      expect(yield* taken(() => Effect.succeed(true))).toBe("writes: answered boolean");
    }),
  );

  it.effect("on bindings: a hang past TAKE_MS is the limiter down, timed out", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(taken(() => Effect.never));
      yield* TestClock.adjust(TAKE_MS - 1);
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(2);
      expect(yield* Fiber.join(fiber)).toBe("writes: timed out");
      // Interrupted from outside, as a request whose client left: interrupted, never counted down.
      const left = yield* Effect.forkChild(taken(() => Effect.never));
      yield* TestClock.adjust(1);
      const exit = yield* Fiber.interrupt(left).pipe(Effect.andThen(Fiber.await(left)));
      expect(Exit.hasInterrupts(exit)).toBe(true);
    }),
  );

  it.effect(
    "a key: a user by their GitHub id, else their login in lower case; a token by a keyed digest",
    () =>
      Effect.gen(function* () {
        const user = (login: string, userId?: number) =>
          ({ _tag: "User", signedIn: { login, userId } }) as unknown as Caller;
        const digest = (t: string) => Effect.succeed(`mac(${t.length})`);
        expect(yield* callerKey(user("Ada", 7001), digest)).toBe("user:7001");
        // Renamed: the same id, the same caller.
        expect(yield* callerKey(user("ada-new", 7001), digest)).toBe("user:7001");
        // A session made before ids were kept: its login, in any case, is one caller.
        expect(yield* callerKey(user("ADA"), digest)).toBe("login:ada");
        expect(yield* callerKey(user("ada"), digest)).toBe("login:ada");
        const token = {
          _tag: "Token",
          token: Redacted.make("ghp_PLANTED0secret"),
        } as unknown as Caller;
        const k = yield* callerKey(token, digest);
        expect(k).toBe("token:mac(18)");
        expect(k).not.toContain("PLANTED");
        // A digest that cannot be made: the limiter down, never a key of nothing.
        const failed = yield* Effect.result(callerKey(token, () => Effect.fail("no key")));
        expect(Result.isFailure(failed) && failed.failure._tag).toBe("LimiterDown");
      }),
  );

  it("a key within its deployment: the whole public URL, so two paths of one host count apart", () => {
    expect(scoped("https://mergeloop.example", "user:7")).toBe("https://mergeloop.example|user:7");
    expect(scoped("https://example.com/a/", "user:7")).toBe("https://example.com/a|user:7");
    expect(scoped("https://example.com/a", "k")).not.toBe(scoped("https://example.com/b", "k"));
    expect(scoped("https://example.com", "k")).not.toBe(scoped("http://example.com", "k"));
  });
});
