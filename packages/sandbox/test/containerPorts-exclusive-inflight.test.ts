import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as CP from "../src/containerPorts.ts";
import type * as R from "../src/runner.ts";
import { requestOf } from "../src/testing.ts";

it.effect("exclusive waits for a platform start after its caller is interrupted", () =>
  Effect.gen(function* () {
    const asked = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    let active = false;
    let running: CP.Running = CP.NONE;
    let row: CP.Row = {};
    const job = {
      request: requestOf("review"),
      digest: "fake-digest",
      attempt: 1,
      acceptedAt: 0,
      derived: { repo: "o/r", agent: true },
      phase: { _tag: "Running", run: 1 },
    } as unknown as R.Job;
    const handle: CP.Handle = {
      container: "box",
      running: Effect.sync(() => running),
      start: (label) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            active = true;
            yield* Deferred.succeed(asked, undefined);
            yield* Deferred.await(finish);
            running = CP.runningAs(label);
            active = false;
            return "started" as const;
          }),
        ),
      destroy: Effect.sync(() => {
        running = CP.NONE;
      }),
      signal: () => Effect.void,
      setInactivityTimeout: () => Effect.void,
      intercept: () => Effect.void,
    };
    const port = CP.make({
      handles: {
        jobbox: handle,
        publisher: {
          ...handle,
          running: Effect.sync(() => (running._tag === "None" ? CP.NONE : CP.OTHER)),
        },
      },
      job: Effect.succeed(job),
      row: {
        get: Effect.sync(() => row),
        update: (f) =>
          Effect.sync(() => {
            const [next, answer] = f(row);
            row = next;
            return answer;
          }),
      },
    });
    const caller = yield* Effect.forkChild(
      port.start({
        _tag: "StartContainer",
        container: "jobbox",
        attempt: 1,
        run: 1,
        inactivityTimeoutMs: 90_000,
      }),
    );
    yield* Deferred.await(asked);
    yield* Fiber.interrupt(caller);
    expect(active).toBe(true);
    const exclusive = yield* Effect.forkChild(port.exclusive(Effect.sync(() => active)));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(finish, undefined);
    expect(yield* Fiber.join(exclusive)).toBe(false);
  }),
);
