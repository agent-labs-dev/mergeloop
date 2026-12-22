// A stack's rebase through the queue's adapter (`adapter.ts`): its start, its layers' deliveries
// and its cancel reach the stack's run (`stackRun.ts`), under the adapter's own lock per queue job.
// Over the run's world, the adapter built over the same runner, GitHub, records and lock.
import { describe, expect, it } from "@effect/vitest";
import type { SandboxJob } from "@mergeloop/queue";
import type { Runner } from "@mergeloop/sandbox";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { consumer, dispatch } from "../src/consumer.ts";
import { FIRST, rebaseRequest, requesterIdOf } from "../src/request.ts";
import { C1, C2, C3, H1, H2, H3, ID, METERED, rid, stack, world } from "./stackWorld.ts";
import { PLACE, rebaseJob, TRUNK_SHA } from "./support.ts";

type World = ReturnType<typeof world>;
const FIXED = "f".repeat(40);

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
        [
          ID,
          {
            kind: "event",
            event: { kind: "Rebased", head: C3, base: TRUNK_SHA, heads: [C1, C2, C3] },
          },
        ],
      ]);
      expect([w.refs.get("refs/heads/pr-1"), w.refs.get("refs/heads/pr-3")]).toEqual([C1, C3]);
    }),
  );

  it.effect("a stack's fix starts its run: the fix of its layer asked, then the layers above", () =>
    Effect.gen(function* () {
      const w = world({ upToDate: [`${TRUNK_SHA}..${H1}`] });
      const fix = {
        ...stack(),
        task: "fix",
        layer: 0,
        head: H1,
        base: TRUNK_SHA,
        failures: [{ name: "ci", details: "1 failed" }],
      } as SandboxJob;
      w.jobs.set(ID, { spec: fix, open: true, startedAt: 0, deadline: Number.MAX_SAFE_INTEGER });
      expect(yield* w.adapter.sandbox.start(fix)).toBeUndefined();
      expect(w.runner.request(rid(1))).toMatchObject({ task: "fix", publishMode: "createOnly" });
      expect(yield* told(w, 1, out(FIXED))).toBe("acked");
      expect(w.runner.request(rid(2))).toMatchObject({
        task: "rebase",
        trunkSha: FIXED,
        upstream: H1,
        baseSha: H1,
      });
    }),
  );

  it.effect(
    "a stack's re-check starts its run: its commit created, the layers above restacked",
    () =>
      Effect.gen(function* () {
        const w = world();
        const recheck = { ...stack(), task: "recheck", layer: 1, head: H2 } as SandboxJob;
        w.jobs.set(ID, {
          spec: recheck,
          open: true,
          startedAt: 0,
          deadline: Number.MAX_SAFE_INTEGER,
        });
        expect(yield* w.adapter.sandbox.start(recheck)).toBeUndefined();
        expect(w.refs.get("refs/heads/pr-2")).toBe(H2);
        expect(w.starts()).toEqual([`start ${rid(3)}`]);
      }),
  );

  it.effect("a stack of one layer is a stack's run all the same", () =>
    Effect.gen(function* () {
      const w = world();
      const one = { ...stack(), layers: stack().layers.slice(0, 1) };
      w.jobs.set(ID, { spec: one, open: true, startedAt: 0, deadline: Number.MAX_SAFE_INTEGER });
      yield* w.adapter.sandbox.start(one);
      expect(w.starts()).toEqual([`start ${rid(1)}`]);
      expect(w.records.get(ID)?.layers).toEqual([1]);
    }),
  );

  it.effect("a layer the runner has not yet taken is not yet, for the queue to start again", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.startsIn = "Accepting";
      const exit = yield* Effect.exit(w.adapter.sandbox.start(stack()));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxNotYet");
    }),
  );

  it.effect("a one-PR delivery for a stack's job is dropped and acked, its spend kept", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.adapter.sandbox.start(stack());
      // The runner holds a one-PR request under the stack job's name, and delivers it.
      yield* w.front.start(
        rebaseRequest(PLACE, { ...rebaseJob(), id: ID }, FIRST, false, TRUNK_SHA, false),
      );
      const d = w.runner.delivery(requesterIdOf(ID, FIRST), out(C1), null, METERED);
      expect(yield* w.adapter.delivered(d)).toBe("ack");
      expect([w.spent.length, w.finished, w.records.get(ID)?.progress.rebased]).toEqual([
        1,
        [],
        [],
      ]);
    }),
  );

  it.effect("a layer's delivery for a one-PR job is dropped and acked, its spend kept", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.adapter.sandbox.start(stack());
      w.jobs.set(ID, {
        spec: rebaseJob(),
        open: true,
        startedAt: 0,
        deadline: Number.MAX_SAFE_INTEGER,
      });
      const d = w.runner.delivery(rid(1), out(C1), null, METERED);
      expect(yield* w.adapter.delivered(d)).toBe("ack");
      expect([w.spent.length, w.finished]).toEqual([1, []]);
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

  it.effect(
    "a stop is taken once the layer in flight stopped: not while its cancel did not reach the runner, nor before",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.adapter.sandbox.start(stack());
        yield* told(w, 1, out(C1));
        const stop = Effect.suspend(() => w.adapter.sandbox.stop?.(ID) ?? Effect.succeed(true));
        w.runner.cancelsLost = 1;
        expect(yield* stop, "the cancel lost").toBe(false);
        expect(w.records.get(ID)?.stop?.layer).toBe(2);
        expect(yield* stop, "asked, not yet stopped").toBe(false);
        w.runner.delivery(rid(2), out(C2), null, METERED);
        expect(yield* stop, "stopped").toBe(true);
        expect(w.records.get(ID)?.stop).toBeNull();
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
