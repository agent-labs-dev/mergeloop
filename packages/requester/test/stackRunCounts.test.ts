// What a stack's run keeps counted of its layers' runs once it is over: as one PR's job, a count
// stands for a run the runner held, and is taken back for one it never held.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FIRST, requesterIdOf, runKeyOf } from "../src/request.ts";
import { ID, out, rid, stack, world } from "./stackWorld.ts";
import { failure } from "./support.ts";

const C1 = "a".repeat(40);
const key = (pr: number) => runKeyOf(ID, requesterIdOf(ID, FIRST, pr));

describe("a stack's run over, its layers' counts", () => {
  it.effect("keep the count of a layer the runner held, that ran, when cancelled", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      expect(w.runsCounted.map(([k]) => k)).toEqual([key(1)]);
      yield* w.run.cancel(ID);
      // Its stop taken once the runner says the layer ended.
      w.runner.delivery(rid(1), failure("Cancelled"));
      yield* w.run.sweep(ID);
      expect(w.takenBack).toEqual([]);
      expect([w.records.get(ID)?.phase, w.records.get(ID)?.asks, yield* w.owing]).toEqual([
        "cancelled",
        [],
        [],
      ]);
    }),
  );

  it.effect("keep a layer's count owed while the runner cannot say it held it", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      // The runner unreachable as the run is cancelled: nothing is taken back on no answer.
      w.runner.down = true;
      yield* w.run.cancel(ID);
      expect(w.takenBack).toEqual([]);
      expect(yield* w.owing).toEqual([ID]);
      // Reached again, it says it held the layer, which ran: its count stands.
      w.runner.down = false;
      w.runner.delivery(rid(1), failure("Cancelled"));
      yield* w.run.sweep(ID);
      expect(w.takenBack).toEqual([]);
      expect(yield* w.owing).toEqual([]);
    }),
  );

  it.effect("take back a refusal's count whose take-back failed, once the run is over", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.refusing = "AtCapacity";
      w.counts.backDown = true;
      // Refused for now, its count's take-back failing: the count stands, its ask kept.
      yield* Effect.exit(w.run.begin(stack()));
      expect(w.records.get(ID)?.asks?.map((a) => a.requesterId)).toEqual([rid(1)]);
      w.counts.backDown = false;
      w.runner.refusing = undefined;
      yield* w.run.cancel(ID);
      expect(w.takenBack).toEqual([[key(1), "not held"]]);
      expect([w.records.get(ID)?.asks, yield* w.owing]).toEqual([[], []]);
    }),
  );

  it.effect("take back a refusal's count once: at the refusal, not again at the end", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.refusing = "AtCapacity";
      yield* Effect.exit(w.run.begin(stack()));
      // Refused for now, its count taken back at once: its ask forgotten with it.
      expect(w.takenBack).toEqual([[key(1), "refused"]]);
      expect(w.records.get(ID)?.asks).toEqual([]);
      w.runner.refusing = undefined;
      yield* w.run.cancel(ID);
      expect(w.takenBack).toEqual([[key(1), "refused"]]);
    }),
  );

  it.effect("owe a take-back that fails, made by the run's next step, as after a restart", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.startsLost = 1;
      yield* Effect.exit(w.run.begin(stack()));
      // The plan's store down as the run is cancelled: the count is owed back, the run unsettled.
      w.counts.backDown = true;
      yield* w.run.cancel(ID);
      expect(w.takenBack).toEqual([]);
      expect(yield* w.owing).toEqual([ID]);
      // The object restarted: the record is all there is. The next step settles it.
      w.counts.backDown = false;
      yield* w.run.sweep(ID);
      expect(w.takenBack).toEqual([[key(1), "not held"]]);
      expect(yield* w.owing).toEqual([]);
    }),
  );

  it.effect("take a layer's count back once, however often the run's end is told", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.startsLost = 1;
      yield* Effect.exit(w.run.begin(stack()));
      yield* w.run.cancel(ID);
      yield* w.run.cancel(ID);
      yield* w.run.sweep(ID);
      expect(w.takenBack).toEqual([[key(1), "not held"]]);
      // A layer that ran ends as it did: its count stands, and its delivery takes nothing back.
      const ran = world();
      yield* ran.run.begin(stack());
      yield* ran.deliver(1, out(C1));
      expect(ran.takenBack).toEqual([]);
    }),
  );
});
