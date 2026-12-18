// A drain asked for while one runs is never lost: the running drain goes round again before it
// settles. Each case holds a drain just past its last commit, the one that found nothing owed, as
// the transaction lets go of the lock and before the drain settles; another call lands then and
// asks for a drain. What it owed runs without the alarm, and `settled` waits for it.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { memoryWorld } from "./support/doneOnce.ts";
import { requestOf } from "./support/request.ts";

/** `w`'s storage, whose `n`th transaction from `hold` on is held once it has committed. */
const holding = (w: ReturnType<typeof memoryWorld>) => {
  let left = 0;
  let held:
    | { readonly at: Deferred.Deferred<void>; readonly go: Deferred.Deferred<void> }
    | undefined;
  const storage: JR.Storage = {
    ...w.storage,
    transaction: (e) =>
      Effect.flatMap(w.storage.transaction(e), (a) => {
        if (held === undefined || left === 0 || --left > 0) return Effect.succeed(a);
        const h = held;
        return Effect.as(
          Effect.andThen(Deferred.succeed(h.at, undefined), Deferred.await(h.go)),
          a,
        );
      }),
  };
  /** Holds the `n`th transaction from now; its `at` once it is held, `go` to let it on. */
  const hold = (n: number) =>
    Effect.gen(function* () {
      held = { at: yield* Deferred.make<void>(), go: yield* Deferred.make<void>() };
      left = n;
      return held;
    });
  return { storage, hold };
};

const caller = { attempt: 1, run: 1 };
const body = { cancel: Effect.void };

describe("a drain asked for while one runs", () => {
  it.effect("runs what a done owed, taken as a drain with nothing owed was settling", () =>
    Effect.gen(function* () {
      const w = memoryWorld();
      const h = holding(w);
      const runner = yield* JR.make(h.storage, w.alarm, w.ports);
      yield* runner.start(requestOf("review"));
      yield* runner.spec(caller);
      yield* runner.upload(caller, "result.json", 2, body);
      yield* runner.settled;
      // The spec asked again: refused, its transaction, then its drain's, which finds nothing.
      const held = yield* h.hold(2);
      const again = yield* Effect.forkChild(runner.spec(caller));
      yield* Deferred.await(held.at);
      // Done, taken as that drain settles: it owes the container's stop and its check.
      expect(yield* runner.done(caller)).toMatchObject({ _tag: "Done" });
      yield* Deferred.succeed(held.go, undefined);
      yield* Fiber.join(again);
      yield* runner.settled;
      // Run with no alarm: nothing is owed now, and the job has moved on.
      expect(w.s.owed).toEqual([]);
      expect(R.stateOf(w.s.job as R.Job)).not.toMatch(/^Running/);
    }),
  );

  it.effect("answers a start asked again as an old attempt's drain with nothing owed settles", () =>
    Effect.gen(function* () {
      const w = memoryWorld();
      // The first attempt's container never starts: it is delivered not started, and retried.
      let starts = 0;
      const ports: JR.Ports = {
        ...w.ports,
        containers: {
          ...w.ports.containers,
          start: () => Effect.succeed(++starts === 1 ? JR.DidNot() : JR.Did()),
        },
      };
      // Told once the transaction that records the second attempt has committed.
      const recorded = yield* Deferred.make<void>();
      const storage: JR.Storage = {
        ...w.storage,
        transaction: (e) =>
          Effect.tap(w.storage.transaction(e), () =>
            w.s.job?.attempt === 2 ? Deferred.succeed(recorded, undefined) : Effect.void,
          ),
      };
      const h = holding({ ...w, storage, ports });
      const runner = yield* JR.make(h.storage, w.alarm, ports);
      const request = requestOf("review");
      yield* runner.start(request);
      yield* runner.settled;
      yield* runner.ack(1);
      yield* runner.settled;
      expect(w.s.job?.phase).toMatchObject({
        _tag: "Delivered",
        result: { failure: "NotStarted" },
      });
      // The ack asked again: its transaction, then its drain's, which finds nothing.
      const held = yield* h.hold(2);
      const ack = yield* Effect.forkChild(runner.ack(1));
      yield* Deferred.await(held.at);
      // Let go only once the start is recorded, its lease owed, and its drain asked for, while
      // that drain is held. Its record is awaited by its commit, never by a count of turns: its
      // digest is the platform's work, not a fiber's. From its commit to its asking there is
      // only the start's own fiber, which a few turns let on.
      const start = yield* Effect.forkChild(runner.start(request));
      yield* Deferred.await(recorded);
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      expect(w.s.job?.attempt).toBe(2);
      yield* Deferred.succeed(held.go, undefined);
      yield* Fiber.join(ack);
      // The new attempt's lease is asked for and the PR read: the start is accepted.
      expect(yield* Fiber.join(start)).toMatchObject({ _tag: "Accepted" });
      expect(w.s.job?.attempt).toBe(2);
    }),
  );

  it.effect(
    "is waited on by `settled` until no drain runs, a new one started as one settled too",
    () =>
      Effect.gen(function* () {
        const w = memoryWorld();
        // The container's stop answers only when the test lets it.
        const stopped = yield* Deferred.make<void>();
        const ports: JR.Ports = {
          ...w.ports,
          containers: {
            ...w.ports.containers,
            stop: () => Effect.as(Deferred.await(stopped), JR.Did()),
          },
        };
        const h = holding({ ...w, ports });
        const runner = yield* JR.make(h.storage, w.alarm, ports);
        yield* runner.start(requestOf("review"));
        yield* runner.spec(caller);
        yield* runner.upload(caller, "result.json", 2, body);
        yield* runner.settled;
        // A drain with nothing owed, held past its last commit, with `settled` asked meanwhile.
        const first = yield* h.hold(2);
        const again = yield* Effect.forkChild(runner.spec(caller));
        yield* Deferred.await(first.at);
        const waited = yield* Effect.forkChild(runner.settled);
        yield* Effect.yieldNow;
        // Its settling held in turn, after it let go of the drain: done starts a new one, which
        // waits on the stop.
        const second = yield* h.hold(1);
        yield* Deferred.succeed(first.go, undefined);
        yield* Deferred.await(second.at);
        yield* runner.done(caller);
        yield* Deferred.succeed(second.go, undefined);
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        // The first drain has settled; the new one runs on: `settled` has not come back.
        expect(yield* runner.draining).toBe(true);
        expect(waited.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(stopped, undefined);
        yield* Fiber.join(waited);
        expect(yield* runner.draining).toBe(false);
        yield* Fiber.join(again);
      }),
  );
});
