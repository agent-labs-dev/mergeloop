// A stack's run goes on only while the queue's job is open (`stackRun.ts`): every step reads the
// job's row first, under the run's lock, and a job closed or gone turns the step into the cancel.
// The schedules here are the ones a step that did not ask first would get wrong: a sweep, a
// replayed start or a delivery for a job the queue closed (and died before its own cancel reached
// the run). Then the lock on every entry, and what the port's contract names.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { FIRST, runKeyOf } from "../src/request.ts";
import { jobHash, restackRef } from "../src/stack.ts";
import { asked, asking, begun, cancelled, halted, stopped } from "../src/stackMachine.ts";
import { restackRefsOf } from "../src/stackRun.ts";
import { C1, C2, C3, ID, METERED, out, rid, stack, world } from "./stackWorld.ts";
import { failure } from "./support.ts";

const ref = (pr: number) => restackRef(ID, pr);
type World = ReturnType<typeof world>;
const close = (w: World) =>
  w.jobs.set(ID, { spec: stack(), open: false, startedAt: 0, deadline: Number.MAX_SAFE_INTEGER });

describe("a step for a job the queue has closed becomes the cancel", () => {
  it.effect("a sweep: its ref deleted and its layer stopped, never left running", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      close(w);
      yield* w.run.sweep(ID);
      expect([w.records.get(ID)?.phase, w.restacks(), w.runner.find(rid(2)).state]).toEqual([
        "cancelled",
        [],
        "Stopping",
      ]);
      w.runner.delivery(rid(2), failure("Cancelled"));
      yield* w.run.sweep(ID);
      expect([w.records.get(ID)?.stop, yield* w.owing]).toEqual([null, []]);
    }),
  );

  it.effect("a sweep after a step died before making its ref: no ref made for the closed job", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      // Layer 1's step dies once its taking is written, before ref 1 is made: after its asking,
      // its ask recorded, and its ask answered.
      w.killWhen((what) => what === "write v5");
      expect(Exit.isFailure(yield* Effect.exit(w.deliver(1, out(C1))))).toBe(true);
      close(w);
      yield* w.run.sweep(ID);
      expect(w.log.filter((l) => l.startsWith("create"))).toEqual([]);
      expect([w.records.get(ID)?.phase, w.restacks()]).toEqual(["cancelled", []]);
    }),
  );

  it.effect("a sweep of an ending told once: not told again for the closed job", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      w.killWhen((what) => what === `ended ${ID}`);
      expect(Exit.isFailure(yield* Effect.exit(w.deliver(3, out(C3))))).toBe(true);
      close(w);
      yield* w.run.sweep(ID);
      expect([w.ended.length, w.records.get(ID)?.phase]).toEqual([1, "cancelled"]);
    }),
  );

  it.effect("a replayed start: no next layer started for the closed job", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      // Layer 1's step dies once ref 1 is made, before layer 2 is asked.
      w.killWhen((what) => what === `create ${ref(1)}`);
      expect(Exit.isFailure(yield* Effect.exit(w.deliver(1, out(C1))))).toBe(true);
      close(w);
      yield* w.run.begin(stack());
      expect(w.starts()).toEqual([`start ${rid(1)}`]);
      expect([w.records.get(ID)?.phase, w.restacks()]).toEqual(["cancelled", []]);
    }),
  );

  it.effect("a delivery that waited on the lock while the job closed: it reads the job anew", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      const go = yield* Deferred.make<void>();
      const holding = yield* Effect.forkChild(w.exclusively(ID, Deferred.await(go)));
      const d = w.runner.delivery(rid(1), out(C1), null, METERED);
      const taking = yield* Effect.forkChild(w.take(d));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      close(w);
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(holding);
      expect(yield* Fiber.join(taking)).toBe("acked");
      expect(w.starts()).toEqual([`start ${rid(1)}`]);
      expect([w.records.get(ID)?.phase, w.restacks(), w.spent.length]).toEqual([
        "cancelled",
        [],
        1,
      ]);
    }),
  );

  it.effect(
    "a delivery whose job's row and run's record are both gone is dropped, its spend kept",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        w.records.delete(ID);
        w.jobs.delete(ID);
        expect(yield* w.deliver(1, out(C1))).toBe("acked");
        expect(w.spent.map((s) => s.jobKey)).toEqual([runKeyOf(ID, rid(1))]);
      }),
  );

  it.effect("a delivery for an open job whose run has no record yet is left", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      w.records.delete(ID);
      expect(yield* w.deliver(1, out(C1))).toBe("left");
    }),
  );
});

describe("every entry of the run takes its lock", () => {
  const held = (w: World) =>
    Effect.gen(function* () {
      const go = yield* Deferred.make<void>();
      const holding = yield* Effect.forkChild(w.exclusively(ID, Deferred.await(go)));
      return {
        release: Effect.andThen(Deferred.succeed(go, undefined), Fiber.join(holding)),
      };
    });

  it.effect("a start waits for the step that holds it", () =>
    Effect.gen(function* () {
      const w = world();
      const { release } = yield* held(w);
      const starting = yield* Effect.forkChild(w.run.begin(stack()));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      expect([w.records.get(ID), w.starts()]).toEqual([undefined, []]);
      yield* release;
      yield* Fiber.join(starting);
      expect(w.starts()).toEqual([`start ${rid(1)}`]);
    }),
  );

  it.effect("a cancel waits for the step that holds it", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      const { release } = yield* held(w);
      const cancelling = yield* Effect.forkChild(w.run.cancel(ID));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      expect(w.records.get(ID)?.phase).toBe("running");
      yield* release;
      yield* Fiber.join(cancelling);
      expect(w.records.get(ID)?.phase).toBe("cancelled");
    }),
  );
});

describe("a stop, and the refs a run could make", () => {
  it.effect("a layer the runner never ran is a stop confirmed, with nothing to cancel", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      w.forget(1);
      yield* w.run.cancel(ID);
      expect([
        w.records.get(ID)?.stop,
        w.runner.calls.filter((c) => c.startsWith("cancel")),
      ]).toEqual([null, []]);
    }),
  );

  it.effect("a delete GitHub refuses is asked once a step, and stays owed", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      w.refusing.set(ref(1), 100);
      yield* w.run.cancel(ID);
      expect([w.refusing.get(ref(1)), w.records.get(ID)?.refs.gone]).toEqual([99, [ref(1)]]);
    }),
  );

  it.effect("a stop is not yet confirmed while a delete GitHub refuses stays owed", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      w.forget(2);
      w.refusing.set(ref(1), 100);
      const stopped = yield* w.run.stop(ID);
      expect([stopped, w.records.get(ID)?.stop, w.records.get(ID)?.refs.gone]).toEqual([
        false,
        null,
        [ref(1)],
      ]);
      w.refusing.delete(ref(1));
      expect(yield* w.run.stop(ID)).toBe(true);
    }),
  );

  it("a cancel keeps a stop owed with no layer in flight; a halt needs a stop", () => {
    const r = asked(
      asking(
        begun([1, 2], ["1".repeat(40), "2".repeat(40)], "b".repeat(40), true),
        {
          index: 0,
          layer: 1,
          variant: FIRST,
          digest: "d",
          onPlan: false,
        },
        null,
      ) as never,
    ) as never;
    const s = stopped(r, 1, "held") as NonNullable<ReturnType<typeof stopped>>;
    expect([s.inFlight, s.stop]).toEqual([null, { layer: 1, variant: FIRST }]);
    expect(cancelled(s)?.stop).toEqual({ layer: 1, variant: FIRST });
    const h = halted(s) as NonNullable<ReturnType<typeof halted>>;
    expect(halted(h)).toBeUndefined();
  });

  it("names every ref a run could make, the job's hash padded to its 16 digits", () => {
    expect(restackRefsOf(ID, [1, 2, 3])).toEqual([ref(1), ref(2), ref(3)]);
    expect(restackRefsOf(ID, [7])).toEqual([ref(7)]);
    // A sixteenth of jobs' hashes start with a zero digit: each is still 16 digits long.
    const hashes = Array.from({ length: 256 }, (_, i) => jobHash(`R/main/1/${i}/0`));
    expect(hashes.every((h) => /^[0-9a-f]{16}$/.test(h))).toBe(true);
    expect(hashes.some((h) => h.startsWith("0"))).toBe(true);
  });
});
