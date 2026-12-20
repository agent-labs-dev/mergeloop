// What a stack's run keeps counted of its layers' runs once it is over: as one PR's job, a count
// stands for a run the runner held, and is taken back for one it never held.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FIRST, requesterIdOf, runKeyOf } from "../src/request.ts";
import { ID, METERED, out, rid, stack, world } from "./stackWorld.ts";
import { failure, unfinished } from "./support.ts";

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
      expect(w.records.get(ID)?.asks).toEqual([rid(1)]);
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

  it.effect("take its stop once the run is over, a count still owed back", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.startsLost = 1;
      yield* Effect.exit(w.run.begin(stack()));
      w.counts.backDown = true;
      // Nothing runs and nothing is owed on GitHub: the stop is taken, the count owed on.
      expect(yield* w.run.stop(ID)).toBe(true);
      expect(w.takenBack).toEqual([]);
      expect(yield* w.owing).toEqual([ID]);
    }),
  );

  it.effect(
    "record nothing of a private repo's layers, and ask the runner nothing of them at the end",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin({ ...stack(), private: true });
        expect(w.records.get(ID)?.asks ?? []).toEqual([]);
        yield* w.run.cancel(ID);
        w.runner.delivery(rid(1), failure("Cancelled"));
        yield* w.run.sweep(ID);
        // Settled with no ask to settle: a sweep asks the runner nothing more.
        const calls = w.runner.calls.length;
        yield* w.run.sweep(ID);
        expect([w.runner.calls.length, w.takenBack, yield* w.owing]).toEqual([calls, [], []]);
      }),
  );

  for (const state of ["Accepting", "Leased"] as const)
    it.effect(
      `keep a layer's ask owed while the runner is still accepting it (${state}), until it rolls back`,
      () =>
        Effect.gen(function* () {
          const w = world();
          w.runner.startsIn = state;
          yield* Effect.exit(w.run.begin(stack()));
          yield* w.run.cancel(ID);
          // Still being accepted: it may roll back, so its count is neither kept nor taken back yet.
          expect([w.takenBack, w.records.get(ID)?.asks]).toEqual([[], [rid(1)]]);
          w.runner.rollsBack(rid(1));
          yield* w.run.sweep(ID);
          expect([w.takenBack, yield* w.owing]).toEqual([[[key(1), "not held"]], []]);
        }),
    );

  it.effect("record a layer's ask once, however often its start is asked again", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.startsLost = 1;
      yield* Effect.exit(w.run.begin(stack()));
      yield* Effect.exit(w.run.begin(stack()));
      expect(w.records.get(ID)?.asks).toEqual([rid(1)]);
    }),
  );

  it.effect("settle a delivered layer's ask as its delivery is taken, not at the run's end", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      expect(w.records.get(ID)?.asks).toEqual([rid(1)]);
      yield* w.deliver(1, out(C1));
      // Layer 1 ran: its ask settled; layer 2 asked now, its own recorded.
      expect(w.records.get(ID)?.asks).toEqual([rid(2)]);
    }),
  );

  it.effect(
    "take back the count of a run refused for good once over, though the store was down",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.runner.invalid = true;
        w.counts.backDown = true;
        // Refused for good, its take-back failing: the run is done, its count owed.
        yield* Effect.exit(w.run.begin(stack()));
        expect([w.records.get(ID)?.phase, yield* w.owing]).toEqual(["done", [ID]]);
        w.counts.backDown = false;
        yield* w.run.sweep(ID);
        expect([w.takenBack, yield* w.owing]).toEqual([[[key(1), "not held"]], []]);
      }),
  );

  it.effect(
    "keep an unanswered start's ask through a replay whose count fails, and take its count back once over",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.runner.startsLost = 1;
        yield* Effect.exit(w.run.begin(stack()));
        expect([w.runsCounted.map(([k]) => k), w.records.get(ID)?.asks]).toEqual([
          [key(1)],
          [rid(1)],
        ]);
        // Asked again with the plan's store down: nothing counted, and the first ask stays.
        w.counts.down = true;
        expect(Exit.isFailure(yield* Effect.exit(w.run.begin(stack())))).toBe(true);
        expect([w.runsCounted.length, w.records.get(ID)?.asks]).toEqual([1, [rid(1)]]);
        w.counts.down = false;
        yield* w.run.cancel(ID);
        // Taken back as a public repo's: a private one's take-back takes nothing.
        expect([w.takenBack, w.privately.at(-1)]).toEqual([
          [[key(1), "not held"]],
          ["takenBack", false],
        ]);
        expect(yield* w.owing).toEqual([]);
      }),
  );

  it.effect(
    "keep a layer's ask, its delivery not taken, until the take-back of a run not run is made",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        const notRun = w.runner.delivery(
          rid(1),
          failure("Unfinished"),
          unfinished("unavailable", "credit balance is too low"),
          METERED,
        );
        w.counts.backDown = true;
        const exit = yield* Effect.exit(w.take(notRun));
        const acked = () => w.runner.calls.some((c) => c.startsWith(`ack ${rid(1)}`));
        expect([Exit.isFailure(exit) || exit.value !== "acked", acked()]).toEqual([true, false]);
        expect(w.records.get(ID)?.asks).toEqual([rid(1)]);
        // Told again, the plan's store back: taken back once, the ask settled with it.
        w.counts.backDown = false;
        yield* w.take(notRun);
        expect([w.takenBack, w.records.get(ID)?.asks ?? [], acked()]).toEqual([
          [[key(1), "not run"]],
          [],
          true,
        ]);
      }),
  );

  it.effect("try an owed take-back once a step", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.startsLost = 1;
      yield* Effect.exit(w.run.begin(stack()));
      w.counts.backDown = true;
      w.counts.backTried = 0;
      // Its layer's stop confirmed in the same step: the failed take-back not tried again in it.
      yield* w.run.cancel(ID);
      expect([w.counts.backTried, yield* w.owing]).toEqual([1, [ID]]);
    }),
  );
});
