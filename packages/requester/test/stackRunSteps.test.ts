// A stack's run, one step at a time (`stackRun.ts`): steps of one run never overlap; a delivery is
// decided from the record before GitHub is read; a run's record outlives it; a layer is stopped,
// or its stop stays owed; a ref is deleted only because the run owes it gone.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { requesterIdOf } from "../src/request.ts";
import { restackRef } from "../src/stack.ts";
import type { InFlight, StackOutcome, StackRecord } from "../src/stackMachine.ts";
import { C1, C2, C3, ID, METERED, out, rid, sha, stack, untagged, world } from "./stackWorld.ts";
import { failure, settings } from "./support.ts";

const ref = (pr: number) => restackRef(ID, pr);

describe("a step of the run, alone", () => {
  it.effect("the store runs two steps of one run made at once one after the other", () =>
    Effect.gen(function* () {
      const w = world();
      const order: Array<string> = [];
      const step = (name: string) =>
        w.exclusively(
          ID,
          Effect.gen(function* () {
            order.push(`${name} in`);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            order.push(`${name} out`);
          }),
        );
      yield* Effect.all([step("a"), step("b")], { concurrency: 2 });
      expect(order).toEqual(["a in", "a out", "b in", "b out"]);
    }),
  );

  it.effect("two steps of one run made at once run one after the other", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      const d = w.runner.delivery(rid(1), out(C1), null, null);
      // Two copies at once: the second waits, then finds the layer taken and changes nothing.
      const both = yield* Effect.all([w.take(d), w.take(d)], { concurrency: 2 });
      expect(both).toEqual(["acked", "acked"]);
      expect(w.log.filter((l) => l.startsWith("create"))).toEqual([`create ${ref(1)}`]);
      expect(w.starts().filter((s) => s === `start ${rid(2)}`)).toEqual([`start ${rid(2)}`]);
    }),
  );

  it.effect("a delivery not awaited is dropped with its spend kept, and GitHub is not read", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      const d = w.runner.delivery(rid(1), out(C1), null, METERED);
      yield* w.take(d);
      const reads = w.reads.length;
      const before = w.records.get(ID);
      // A copy, taken already; another variant's of the same layer; an earlier attempt of layer 2.
      expect(yield* w.take(d)).toBe("acked");
      const fixFirst = requesterIdOf(ID, { beforeFix: true, merge: false }, 2);
      yield* w.runner.port.start({ ...untagged(w.runner.request(rid(2))), requesterId: fixFirst });
      expect(yield* w.take(w.runner.delivery(fixFirst, out(C2), null, METERED))).toBe("acked");
      const early = w.runner.delivery(rid(2), out(C2), null, METERED);
      Object.assign(w.runner.find(rid(2)), { attempt: 2, state: "Running:working" });
      expect(yield* w.take(early)).toBe("acked");
      expect([w.records.get(ID)?.progress, w.reads.length]).toEqual([before?.progress, reads]);
      expect(w.recorded).toEqual([`${rid(1)}:1`, `${rid(1)}:1`, `${fixFirst}:1`, `${rid(2)}:1`]);
      expect(w.spent.length).toBe(4);
    }),
  );

  it.effect(
    "a delivery whose commit GitHub will not read is left for the runner to tell again",
    () =>
      Effect.gen(function* () {
        const w = world({ unreadable: true });
        yield* w.run.begin(stack());
        expect(yield* w.deliver(1, out(C1))).toBe("left");
        expect(w.records.get(ID)?.inFlight?.layer).toBe(1);
      }),
  );

  it.effect(
    "a layer's delivery of another task than a rebase or a fix is not the run's: left",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        const d = w.runner.delivery(rid(1), out(C1), null, null);
        const asReview = { ...d, request: { ...d.request, task: "review" } } as typeof d;
        w.runner.told.set(`${w.runner.find(rid(1)).key}#1`, asReview);
        expect(yield* w.take(asReview)).toBe("left");
        expect([w.recorded, w.records.get(ID)?.progress.rebased]).toEqual([[], []]);
      }),
  );

  it.effect("a fix's delivery to a rebase's run is not the layer it waits on: dropped", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      const d = w.runner.delivery(rid(1), out(C1), null, null);
      const asFix = { ...d, request: { ...d.request, task: "fix" } } as typeof d;
      w.runner.told.set(`${w.runner.find(rid(1)).key}#1`, asFix);
      expect(yield* w.take(asFix)).toBe("acked");
      expect([w.records.get(ID)?.progress.rebased, w.records.get(ID)?.fixed]).toEqual([[], null]);
    }),
  );
});

describe("a run's record outlives the run", () => {
  it.effect(
    "begun only while the queue has its job open; a replayed start of an ended run changes nothing",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.jobs.set(ID, {
          spec: stack(),
          open: false,
          startedAt: 0,
          deadline: Number.MAX_SAFE_INTEGER,
        });
        yield* w.run.begin(stack());
        expect([w.records.get(ID), w.starts()]).toEqual([undefined, []]);
        w.jobs.set(ID, {
          spec: stack(),
          open: true,
          startedAt: 0,
          deadline: Number.MAX_SAFE_INTEGER,
        });
        yield* w.run.begin(stack());
        for (const [pr, c] of [
          [1, C1],
          [2, C2],
          [3, C3],
        ] as const)
          yield* w.deliver(pr, out(c));
        const starts = w.starts().length;
        yield* w.run.begin(stack());
        expect([w.ended.length, w.starts().length, w.records.get(ID)?.phase]).toEqual([
          1,
          starts,
          "done",
        ]);
      }),
  );

  it.effect("an ending whose telling fails is told again by the run's next step", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      // The queue's store fails the telling: the branches moved, the queue not told.
      w.failTells(1);
      expect(Exit.isFailure(yield* Effect.exit(w.deliver(3, out(C3))))).toBe(true);
      expect([w.finished.length, w.updates.length, w.records.get(ID)?.phase]).toEqual([
        0,
        1,
        "ending",
      ]);
      yield* w.run.sweep(ID);
      // Told again; the branches, at the run's commits, read as moved, not moved again.
      expect([w.finished.length, w.updates.length, w.records.get(ID)?.phase]).toEqual([
        1,
        1,
        "done",
      ]);
    }),
  );

  it.effect("an ending told, its step dying before it is written, is told no more", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      w.killWhen((what) => what === `ended ${ID}`);
      expect(Exit.isFailure(yield* Effect.exit(w.deliver(3, out(C3))))).toBe(true);
      yield* w.run.sweep(ID);
      // The telling closed the queue's job: the replay finds it closed, and cancels.
      expect([w.finished.length, w.records.get(ID)?.phase, w.restacks()]).toEqual([
        1,
        "cancelled",
        [],
      ]);
    }),
  );

  it.effect("a layer that fails ends the run with its delivery, every ref deleted", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, failure("Unfinished", "the agent ran out of turns"));
      const [[, o]] = w.ended as [[string, StackOutcome]];
      expect(o.kind === "failed" && [o.index, o.reason, o.delivery?.who.requesterId]).toEqual([
        1,
        "the agent ran out of turns",
        rid(2),
      ]);
      expect(w.restacks()).toEqual([]);
    }),
  );
});

describe("a layer is stopped, or the run still owes its stop", () => {
  it.effect(
    "cancelled with the runner unreachable: the refs deleted, the stop owed until confirmed",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        yield* w.deliver(1, out(C1));
        const status = w.runner.port.status;
        Object.assign(w.front, { status: () => Effect.fail("the runner is down") });
        yield* w.run.cancel(ID);
        expect([w.restacks(), w.records.get(ID)?.stop?.layer]).toEqual([[], 2]);
        Object.assign(w.front, { status });
        // Asked to stop, the layer is stopping: still owed.
        yield* w.run.sweep(ID);
        expect([w.runner.find(rid(2)).state, w.records.get(ID)?.stop?.layer]).toEqual([
          "Stopping",
          2,
        ]);
        // The runner tells it stopped: the stop is confirmed, and the run owes nothing.
        w.runner.delivery(rid(2), failure("Cancelled"));
        yield* w.run.sweep(ID);
        expect(w.records.get(ID)?.stop).toBeNull();
      }),
  );

  it.effect(
    "the runner holding another request under a layer's name: stopped, then the run ends",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        Object.assign(w.runner.find(rid(1)), { digest: "f".repeat(64) });
        w.records.delete(ID);
        yield* w.run.begin(stack());
        // Its stop not yet confirmed: the ending waits.
        expect([w.ended, w.records.get(ID)?.stop?.layer]).toEqual([[], 1]);
        w.runner.delivery(rid(1), failure("Cancelled"));
        yield* w.run.sweep(ID);
        expect(w.ended.map(([, o]) => o.kind === "failed" && o.reason)).toEqual([
          "the job runner holds another request under the layer's name",
        ]);
      }),
  );

  it.effect(
    "a run's whose queue job ended: cancelled at its delivery, its refs deleted, its spend kept",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        yield* w.deliver(1, out(C1));
        w.jobs.set(ID, {
          spec: stack(),
          open: false,
          startedAt: 0,
          deadline: Number.MAX_SAFE_INTEGER,
        });
        expect(yield* w.deliver(2, out(C2))).toBe("acked");
        expect([w.restacks(), w.records.get(ID)?.phase, w.spent.length]).toEqual([
          [],
          "cancelled",
          2,
        ]);
      }),
  );

  it.effect("a delete GitHub refuses stays owed, listed, and is done when it can be", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      w.refusing.set(ref(1), 100);
      yield* w.run.cancel(ID);
      expect([w.restacks(), w.records.get(ID)?.refs.gone]).toEqual([[ref(1)], [ref(1)]]);
      w.refusing.delete(ref(1));
      w.runner.delivery(rid(2), failure("Cancelled"));
      yield* w.run.sweep(ID);
      expect([w.restacks(), w.records.get(ID)?.refs.gone]).toEqual([[], []]);
    }),
  );

  it.effect("no ref is deleted that the run did not make: not a branch, not another run's", () =>
    Effect.gen(function* () {
      const w = world();
      w.refs.set("refs/heads/mergeloop/restack-1", sha("f"));
      w.refs.set(restackRef("R/main/1/2/0", 1), sha("f"));
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.run.cancel(ID);
      expect([
        w.refs.get("refs/heads/mergeloop/restack-1"),
        w.refs.get(restackRef("R/main/1/2/0", 1)),
      ]).toEqual([sha("f"), sha("f")]);
    }),
  );

  it.effect("a write that loses under the run's lock fails the step loudly", () =>
    Effect.gen(function* () {
      const w = world();
      w.outside(1);
      const exit = yield* Effect.exit(w.run.begin(stack()));
      expect(Exit.isFailure(exit) && String(exit.cause).includes("moved under its lock")).toBe(
        true,
      );
    }),
  );

  it.effect("a delete GitHub refuses does not keep the ending from being told", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      w.refusing.set(ref(2), 100);
      yield* w.deliver(3, out(C3));
      expect([w.ended.length, w.records.get(ID)?.phase, w.records.get(ID)?.refs.gone]).toEqual([
        1,
        "done",
        [ref(2)],
      ]);
      // Asked once in that step, though the step went on through the ending.
      expect(w.refusing.get(ref(2))).toBe(99);
    }),
  );

  it.effect(
    "a run's whose queue job row is gone: cancelled at its delivery, its refs deleted",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        yield* w.deliver(1, out(C1));
        w.jobs.delete(ID);
        expect(yield* w.deliver(2, out(C2))).toBe("acked");
        expect([w.restacks(), w.records.get(ID)?.phase]).toEqual([[], "cancelled"]);
      }),
  );

  it.effect(
    "a delivery not awaited still settles the run: a layer its step died before asking is asked",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        const d = w.runner.delivery(rid(1), out(C1), null, null);
        // The step that takes layer 1 dies once ref 1 is made, before layer 2 is asked.
        w.killAt(w.actions() + 1);
        expect(Exit.isFailure(yield* Effect.exit(w.take(d)))).toBe(true);
        expect(w.starts()).not.toContain(`start ${rid(2)}`);
        // The runner tells layer 1 again: not awaited now, and yet the run goes on.
        expect(yield* w.take(d)).toBe("acked");
        expect(w.starts()).toContain(`start ${rid(2)}`);
      }),
  );

  it.effect(
    "a layer asked again asks what it asked first, though the credential read now differs",
    () =>
      Effect.gen(function* () {
        const w = world();
        // An OpenAI agent: only its credential can be a ChatGPT login.
        const job = { ...stack(), settings: settings({ provider: "openai", model: "gpt-x" }) };
        w.jobs.set(ID, { spec: job, open: true, startedAt: 0, deadline: Number.MAX_SAFE_INTEGER });
        w.onPlan(true);
        yield* w.run.begin(job);
        w.onPlan(false);
        // As if its step died between writing the asking and the runner taking it: the runner
        // holds nothing under the name, and the sweep asks again.
        w.forget(1);
        const r = w.records.get(ID) as StackRecord;
        w.records.set(ID, { ...r, inFlight: { ...(r.inFlight as InFlight), asked: false } });
        yield* w.run.sweep(ID);
        expect([w.records.get(ID)?.phase, w.runner.request(rid(1)).settings.onPlan]).toEqual([
          "running",
          true,
        ]);
      }),
  );

  it.effect("a delivery of another repository's or installation's layer is not the run's", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      const d = w.runner.delivery(rid(1), out(C1), null, null);
      for (const who of [{ installationId: 8 }, { repoId: 71 }])
        expect(yield* w.run.delivered({ ...d, who: { ...d.who, ...who } })).toBe("leave");
      expect(w.recorded).toEqual([]);
    }),
  );
});
