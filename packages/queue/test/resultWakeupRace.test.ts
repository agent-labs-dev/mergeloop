import { expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Stores } from "../../store/test/support.ts";
import { laneKey } from "../src/Loop.ts";
import { Queue, RESULTS } from "../src/Queue.ts";
import { Sandbox } from "../src/Sandbox.ts";
import { defaultSettings, FeaturesOff, QueueConfig, Workspace } from "../src/Seams.ts";
import { Fake } from "./support/FakeGitHub.ts";

it.effect("aResultArrivingWhileResultsAreReadKeepsItsWakeup", () => {
  let gates:
    | { readonly read: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
    | undefined;
  const stores = Layer.effect(
    QueueStore,
    Effect.map(QueueStore, (q) =>
      QueueStore.of({
        ...q,
        job: (id) =>
          Effect.gen(function* () {
            const before = yield* q.job(id);
            if (id === "second" && gates !== undefined) {
              const { read, release } = gates;
              gates = undefined;
              yield* Deferred.succeed(read, undefined);
              yield* Deferred.await(release);
            }
            return before;
          }),
      }),
    ),
  ).pipe(Layer.provideMerge(Stores));
  const env = Layer.mergeAll(
    new Fake().layer(),
    FeaturesOff,
    QueueConfig.layer(),
    Workspace.layer(defaultSettings()),
    Layer.succeed(
      Sandbox,
      Sandbox.of({
        start: () => Effect.succeed(undefined),
        cancel: () => Effect.void,
        ending: () => Effect.void,
      }),
    ),
  );
  const layer = Queue.layer(Option.getOrThrow(RepoName.parse("o/r"))).pipe(
    Layer.provideMerge(env),
    Layer.provideMerge(stores),
  );
  return Effect.gen(function* () {
    const queue = yield* Queue;
    const q = yield* QueueStore;
    const now = yield* Clock.currentTimeMillis;
    for (const id of ["first", "second"]) {
      yield* q.addJob({
        id,
        trunk: id,
        pr: 1,
        spec: {},
        startedAt: now,
        deadline: now + 2_400_000,
      });
    }
    // Only the second job is still waiting in a lane. The first callback starts this sweep.
    yield* q.saveRun("second", {
      kind: "job",
      waiting: { kind: "sandbox", id: "second", started: true },
    });
    yield* q.arm(laneKey("second"), now + 2_400_000);
    const result = { kind: "error", reason: "executor stopped", agentUnavailable: null } as const;
    yield* queue.jobFinished("first", result);
    const read = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    gates = { read, release };
    const step = yield* Effect.forkChild(queue.step());
    yield* Deferred.await(read);
    // A separate callback request gets a turn after the read, before the step commits.
    const callback = yield* Effect.forkChild(queue.jobFinished("second", result));
    for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(step);
    yield* Fiber.join(callback);
    expect(Option.isSome(Option.getOrThrow(yield* q.job("second")).result)).toBe(true);
    // Either the lane was woken, or another result sweep must remain due to notice it.
    expect(
      (yield* q.wakeups).some(
        (w) => (w.key === RESULTS || w.key === laneKey("second")) && w.at <= now,
      ),
    ).toBe(true);
  }).pipe(Effect.provide(layer));
});

/**
 * Every interleaving of a job's callback with a step reading the results: the callback is let
 * run at each of the step's calls of its stores, in turn, and at none. Whatever the turn, a
 * result stored was either seen by the step, which woke its lane, or left a results wakeup due
 * now: never only the lane's own deadline.
 */
it.effect("aResultIsSeenOrWokenForEveryTurnTheCallbackTakes", () =>
  Effect.gen(function* () {
    // How many calls the step makes: the turns the callback may take.
    const turns = yield* interleaved(Number.POSITIVE_INFINITY);
    expect(turns.calls).toBeGreaterThan(5);
    for (let at = 0; at <= turns.calls; at++) {
      const r = yield* interleaved(at);
      expect(r.stored, `turn ${at}`).toBe(true);
      expect(r.woken, `turn ${at}`).toBe(true);
    }
  }),
);

/** The race, the callback let run at the step's `at`-th store call. */
const interleaved = (at: number) =>
  Effect.gen(function* () {
    let calls = 0;
    let depth = 0;
    let callback: Effect.Effect<void, unknown> | undefined;
    // Nothing runs inside a transaction: an object's storage closes its input gate meanwhile.
    const turn = Effect.suspend(() => {
      if (depth > 0) return Effect.void;
      calls += 1;
      if (calls !== at || callback === undefined) return Effect.void;
      const run = callback;
      callback = undefined;
      return Effect.orDie(run);
    });
    type Fn = (...a: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown, unknown>;
    const hooked = <S extends object>(service: S): S => {
      const out: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(service)) {
        if (name === "transaction") {
          out[name] = (body: Effect.Effect<unknown, unknown, unknown>) =>
            Effect.andThen(
              turn,
              (value as Fn)(
                Effect.acquireUseRelease(
                  Effect.sync(() => void depth++),
                  () => body,
                  () => Effect.sync(() => void depth--),
                ),
              ),
            );
        } else if (typeof value === "function") {
          out[name] = (...args: ReadonlyArray<unknown>) =>
            Effect.andThen(turn, () => (value as Fn)(...args));
        } else if (Effect.isEffect(value)) {
          out[name] = Effect.andThen(turn, value);
        } else {
          out[name] = value;
        }
      }
      return out as S;
    };
    const stores = Layer.mergeAll(
      Layer.effect(
        QueueStore,
        Effect.map(QueueStore, (q) => QueueStore.of(hooked(q))),
      ),
      Layer.effect(
        RepoStore,
        Effect.map(RepoStore, (s) => RepoStore.of(hooked(s))),
      ),
    ).pipe(Layer.provideMerge(Stores));
    const env = Layer.mergeAll(
      new Fake().layer(),
      FeaturesOff,
      QueueConfig.layer(),
      Workspace.layer(defaultSettings()),
      Layer.succeed(
        Sandbox,
        Sandbox.of({
          start: () => Effect.succeed(undefined),
          cancel: () => Effect.void,
          ending: () => Effect.void,
        }),
      ),
    );
    const layer = Queue.layer(Option.getOrThrow(RepoName.parse("o/r"))).pipe(
      Layer.provideMerge(env),
      Layer.provideMerge(stores),
    );
    return yield* Effect.gen(function* () {
      const queue = yield* Queue;
      const q = yield* QueueStore;
      const now = yield* Clock.currentTimeMillis;
      for (const id of ["first", "second"]) {
        yield* q.addJob({
          id,
          trunk: id,
          pr: 1,
          spec: {},
          startedAt: now,
          deadline: now + 2_400_000,
        });
      }
      yield* q.saveRun("second", {
        kind: "job",
        waiting: { kind: "sandbox", id: "second", started: true },
      });
      yield* q.arm(laneKey("second"), now + 2_400_000);
      const result = { kind: "error", reason: "executor stopped", agentUnavailable: null } as const;
      yield* queue.jobFinished("first", result);
      calls = 0;
      callback = queue.jobFinished("second", result);
      yield* queue.step();
      // A callback not yet run comes after the step.
      if (callback !== undefined) yield* callback;
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      const stored = Option.exists(yield* q.job("second"), (j) => Option.isSome(j.result));
      const woken = (yield* q.wakeups).some(
        (w) => (w.key === RESULTS || w.key === laneKey("second")) && w.at <= now,
      );
      return { calls, stored, woken };
    }).pipe(Effect.provide(layer));
  });
