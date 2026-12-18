// A stack's rebase through the queue's adapter (`adapter.ts`): its start, its layers' deliveries
// and its cancel reach the stack's run (`stackRun.ts`), under the adapter's own lock per queue job.
// Over the run's world, the adapter built over the same runner, GitHub, records and lock.
import { describe, expect, it } from "@effect/vitest";
import type { Runner } from "@mergeloop/sandbox";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { consumer, dispatch } from "../src/consumer.ts";
import { C1, C2, C3, H1, H3, ID, rid, stack, world } from "./stackWorld.ts";
import { TRUNK_SHA } from "./support.ts";

type World = ReturnType<typeof world>;

/** Layer `pr`'s delivery, through the consumer, to the adapter. */
const told = (w: World, pr: number, ending: Runner.Result) =>
  dispatch([
    consumer({ runner: w.front, delivered: w.adapter.delivered, started: w.adapter.started }),
  ])(w.runner.message(w.runner.delivery(rid(pr), ending, null, null)));
const out = (c: string): Runner.Result => ({ _tag: "Output", output: c });

describe("a stack's rebase, through the queue's adapter", () => {
  it.effect("starts its run, attaches a replayed start, and takes each layer's delivery", () =>
    Effect.gen(function* () {
      const w = world();
      expect(yield* w.adapter.sandbox.start(stack())).toBeUndefined();
      expect(yield* w.adapter.sandbox.start(stack())).toBeUndefined();
      expect(w.starts()).toEqual([`start ${rid(1)}`]);
      expect(yield* told(w, 1, out(C1))).toBe("acked");
      expect(yield* told(w, 2, out(C2))).toBe("acked");
      expect(yield* told(w, 3, out(C3))).toBe("acked");
      expect(w.finished).toEqual([
        [ID, { kind: "event", event: { kind: "Rebased", head: C3, base: TRUNK_SHA } }],
      ]);
      expect([w.refs.get("refs/heads/pr-1"), w.refs.get("refs/heads/pr-3")]).toEqual([C1, C3]);
    }),
  );

  it.effect("a cancel stops the layer in flight, and every ref goes", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.adapter.sandbox.start(stack());
      yield* told(w, 1, out(C1));
      yield* w.adapter.sandbox.cancel(ID);
      expect(w.log).toContain(`cancel ${rid(2)}`);
      expect([w.records.get(ID)?.phase, w.records.get(ID)?.stop?.layer]).toEqual(["cancelled", 2]);
      expect(w.finished).toEqual([]);
      expect([w.refs.get("refs/heads/pr-1"), w.refs.get("refs/heads/pr-3")]).toEqual([H1, H3]);
    }),
  );

  it.effect("the sweep, through the adapter, cancels the run of a job the queue closed", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.adapter.sandbox.start(stack());
      const j = w.jobs.get(ID);
      if (j !== undefined) w.jobs.set(ID, { ...j, open: false });
      yield* w.adapter.sweep(ID);
      expect([w.records.get(ID)?.phase, w.log]).toEqual([
        "cancelled",
        expect.arrayContaining([`cancel ${rid(1)}`]),
      ]);
    }),
  );

  it.effect("a cancel waits for the step of the job that holds its lock", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.adapter.sandbox.start(stack());
      const go = yield* Deferred.make<void>();
      const holding = yield* Effect.forkChild(w.exclusively(ID, Deferred.await(go)));
      yield* Effect.yieldNow;
      const cancelling = yield* Effect.forkChild(w.adapter.sandbox.cancel(ID));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      expect(w.records.get(ID)?.phase).toBe("running");
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(holding);
      yield* Fiber.join(cancelling);
      expect(w.records.get(ID)?.phase).toBe("cancelled");
    }),
  );

  it.effect("a layer's delivery waits for the step of the job that holds its lock", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.adapter.sandbox.start(stack());
      const go = yield* Deferred.make<void>();
      const holding = yield* Effect.forkChild(w.exclusively(ID, Deferred.await(go)));
      yield* Effect.yieldNow;
      const taking = yield* Effect.forkChild(told(w, 1, out(C1)));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      expect(w.records.get(ID)?.progress.rebased).toEqual([]);
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(holding);
      expect(yield* Fiber.join(taking)).toBe("acked");
      expect(w.records.get(ID)?.progress.rebased).toEqual([C1]);
    }),
  );
});
