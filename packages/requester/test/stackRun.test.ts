// A stack's rebase run from its record (`stackRun.ts`): each step alone under its run's lock,
// writing its transition, then making what the record owes true in order. Over the queue's front
// and the requester's fake runner; each delivery through the consumer.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FIRST, layerRowAttempt, runKeyOf } from "../src/request.ts";
import { restackRef } from "../src/stack.ts";
import { C1, C2, C3, H1, H2, H3, ID, METERED, out, rid, stack, world } from "./stackWorld.ts";
import { failure, TRUNK_SHA, unfinished } from "./support.ts";

const ref = (pr: number) => restackRef(ID, pr);

describe("crates/mergepatrol/src/queue.rs rebase_layers: a stack's layers, one job each", () => {
  it.effect(
    "bottom to top, each onto a ref made once at the commit below, every ref kept until told",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        expect(w.starts()).toEqual([`start ${rid(1)}`]);
        expect(yield* w.deliver(1, out(C1))).toBe("acked");
        expect([w.restacks(), w.refs.get(ref(1))]).toEqual([[ref(1)], C1]);
        expect(w.runner.request(rid(2))).toMatchObject({
          trunkSha: C1,
          base: "pr-1",
          upstream: H1,
          ontoRef: ref(1),
        });
        expect(yield* w.deliver(2, out(C2))).toBe("acked");
        expect(w.restacks()).toEqual([ref(1), ref(2)]);
        expect(yield* w.deliver(3, out(C3))).toBe("acked");
        expect(w.ended).toEqual([
          [
            ID,
            {
              kind: "created",
              trunkSha: TRUNK_SHA,
              heads: [H1, H2, H3],
              progress: { rebased: [C1, C2, C3], moved: [0, 1, 2], merged: [] },
              resolved: [],
              fixed: null,
            },
          ],
        ]);
        expect([w.restacks(), w.records.get(ID)?.phase]).toEqual([[], "done"]);
        // Each ref made once, deleted once, only once the run is told; the top's too.
        expect(
          w.log.filter(
            (l) => l.startsWith("create") || l.startsWith("delete") || l.startsWith("ended"),
          ),
        ).toEqual([
          `create ${ref(1)}`,
          `create ${ref(2)}`,
          `create ${ref(3)}`,
          `ended ${ID}`,
          `delete ${ref(1)}`,
          `delete ${ref(2)}`,
          `delete ${ref(3)}`,
        ]);
        // One update moved every layer, each leased on its head as the run found it.
        expect(w.updates).toEqual([
          [
            { branch: "pr-1", before: H1, after: C1, force: true },
            { branch: "pr-2", before: H2, after: C2, force: true },
            { branch: "pr-3", before: H3, after: C3, force: true },
          ],
        ]);
        expect(w.finished).toEqual([
          [
            ID,
            {
              kind: "event",
              event: { kind: "Rebased", head: C3, base: TRUNK_SHA, heads: [C1, C2, C3] },
            },
          ],
        ]);
      }),
  );

  it.effect(
    "a layer already on its base gets no job, and the next goes onto a ref at its head",
    () =>
      Effect.gen(function* () {
        const w = world({ upToDate: [`${TRUNK_SHA}..${H1}`] });
        yield* w.run.begin(stack());
        expect(w.starts()).toEqual([`start ${rid(2)}`]);
        expect([w.refs.get(ref(1)), w.runner.request(rid(2))]).toMatchObject([
          H1,
          { trunkSha: H1, ontoRef: ref(1), update: "either" },
        ]);
        // Unrelated histories: GitHub's compare finds no base: not on it, as the Rust's ancestry.
        const u = world({ unrelated: [`${TRUNK_SHA}..${H1}`] });
        yield* u.run.begin(stack());
        expect(u.starts()).toEqual([`start ${rid(1)}`]);
      }),
  );

  it.effect("a top layer already on its base gets no job, and no ref", () =>
    Effect.gen(function* () {
      const w = world({ upToDate: [`${C2}..${H3}`] });
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      expect(w.log.filter((l) => l.startsWith("create"))).toEqual([
        `create ${ref(1)}`,
        `create ${ref(2)}`,
      ]);
      expect([w.starts().length, w.records.get(ID)?.phase, w.restacks()]).toEqual([2, "done", []]);
    }),
  );

  // `getting_ready.rs`: the run's part, the merge read from the created commit's parents.
  it.effect("a_layer_over_a_rebased_one_is_rebased_too", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      expect(w.runner.request(rid(1)).update).toBe("either");
      yield* w.deliver(1, out(C1));
      expect(w.runner.request(rid(2)).update).toBe("rebase");
    }),
  );

  it.effect("a_layer_over_a_merged_one_may_merge_too", () =>
    Effect.gen(function* () {
      const w = world({ merges: [C1] });
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      expect(w.runner.request(rid(2)).update).toBe("either");
    }),
  );

  it.effect("a layer whose agent resolved a conflict is told so, for its approval", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      const resolved = {
        outcome: { type: "done" as const },
        events: [{ kind: "resolved", message: "" }],
      };
      yield* w.take(w.runner.delivery(rid(1), out(C1), resolved, null));
      yield* w.deliver(2, out(C2));
      yield* w.deliver(3, out(C3));
      expect(w.ended.map(([, o]) => o.kind === "created" && o.resolved)).toEqual([[0]]);
    }),
  );

  it.effect("each layer's spend under its own run's key, of the stack's job", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      for (const [pr, c] of [
        [1, C1],
        [2, C2],
        [3, C3],
      ] as const)
        yield* w.deliver(pr, out(c));
      expect(w.spent.map((s) => [s.jobKey, s.pr, s.attempt])).toEqual(
        [1, 2, 3].map((pr) => [runKeyOf(ID, rid(pr)), pr, layerRowAttempt(pr, FIRST, 1)]),
      );
    }),
  );
});

describe("a stack's run and the fair-use count of its runs", () => {
  const key = (pr: number) => runKeyOf(ID, rid(pr));

  it.effect(
    "counts each layer's run just before it is asked, once however often the run is begun",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        yield* w.run.begin(stack());
        expect(w.runsCounted).toEqual([[key(1), 0]]);
        expect(yield* w.deliver(1, out(C1))).toBe("acked");
        expect(w.runsCounted).toEqual([
          [key(1), 0],
          [key(2), 1],
        ]);
      }),
  );

  it.effect(
    "a count that fails asks no layer; begun again once the plan is back, it counts, then asks",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.counts.down = true;
        const exit = yield* Effect.exit(w.run.begin(stack()));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(w.starts()).toEqual([]);
        w.counts.down = false;
        yield* w.run.begin(stack());
        expect([w.runsCounted, w.starts()]).toEqual([[[key(1), 0]], [`start ${rid(1)}`]]);
      }),
  );

  it.effect("may be stopped while its layers run, and not once it ended or was cancelled", () =>
    Effect.gen(function* () {
      const w = world();
      const stoppable = w.adapter.sandbox.stoppable;
      if (stoppable === undefined) throw new Error("the adapter says nothing of a stop");
      // No run recorded: the run says nothing, and the adapter asks the runner of one PR's job.
      expect(yield* w.run.stoppable(ID)).toBeUndefined();
      yield* w.run.begin(stack());
      expect([yield* w.run.stoppable(ID), yield* stoppable(ID)]).toEqual([true, true]);
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      // Ending: its branches moved, the queue's telling failed, so it is still to tell.
      w.failTells(1);
      expect(Exit.isFailure(yield* Effect.exit(w.deliver(3, out(C3))))).toBe(true);
      expect(w.records.get(ID)?.phase).toBe("ending");
      expect([yield* w.run.stoppable(ID), yield* stoppable(ID)]).toEqual([false, false]);
      // Past its publish, its stop is not taken, whoever asks: it tells what it did.
      expect(yield* w.run.stop(ID)).toBe(false);
      expect(w.records.get(ID)?.phase).toBe("ending");
      yield* w.run.sweep(ID);
      expect([w.records.get(ID)?.phase, w.finished.length]).toEqual(["done", 1]);
      expect([yield* w.run.stoppable(ID), yield* stoppable(ID)]).toEqual([false, false]);
      // Cancelled while it ran.
      const off = world();
      yield* off.run.begin(stack());
      yield* off.run.cancel(ID);
      expect(yield* off.run.stoppable(ID)).toBe(false);
    }),
  );

  it.effect("ended failed and not yet told, is stopped: no branch of it moved", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      // A layer fails, and the queue's telling of it fails: still to tell, nothing published.
      w.failTells(1);
      yield* Effect.exit(w.deliver(2, failure("Unfinished", "the agent ran out of turns")));
      const ending = w.records.get(ID);
      expect([ending?.phase, ending?.outcome?.kind]).toEqual(["ending", "failed"]);
      expect(yield* w.run.stop(ID)).toBe(true);
      expect(w.records.get(ID)?.phase).toBe("cancelled");
      expect(w.updates).toEqual([]);
    }),
  );

  it.effect("is judged by its record alone: the runner not asked, nor its failure taken", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      const stoppable = w.adapter.sandbox.stoppable;
      if (stoppable === undefined) throw new Error("the adapter says nothing of a stop");
      // The runner down: a stack's run is read from its record, and runs on.
      w.runner.down = true;
      expect(yield* stoppable(ID)).toBe(true);
      w.runner.down = false;
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      w.failTells(1);
      yield* Effect.exit(w.deliver(3, out(C3)));
      w.runner.down = true;
      expect(yield* stoppable(ID)).toBe(false);
    }),
  );

  it.effect("is never counted for a stack whose every layer is up to date: no run is asked", () =>
    Effect.gen(function* () {
      const w = world({ upToDate: [`${TRUNK_SHA}..${H1}`, `${H1}..${H2}`, `${H2}..${H3}`] });
      yield* w.run.begin(stack());
      expect([w.runsCounted, w.starts()]).toEqual([[], []]);
    }),
  );

  it.effect(
    "a run the sweep picks up before its start counted counts its first layer as it asks it",
    () =>
      Effect.gen(function* () {
        // The start wrote the run's record and failed at its count: the run owes its first ask.
        const w = world();
        w.counts.down = true;
        yield* Effect.exit(w.run.begin(stack()));
        // The sweep while the plan is still down asks nothing.
        yield* Effect.exit(w.run.sweep(ID));
        expect([w.runsCounted, w.starts()]).toEqual([[], []]);
        // Once it is back, the sweep counts the layer as it asks it; the start begun again then
        // counts nothing more, its layer in flight.
        w.counts.down = false;
        yield* w.run.sweep(ID);
        yield* w.run.begin(stack());
        expect([w.runsCounted, w.starts()]).toEqual([[[key(1), 0]], [`start ${rid(1)}`]]);
      }),
  );

  it.effect(
    "a start begun again late counts nothing for a layer already asked, and a plan down then fails nothing",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        expect(yield* w.deliver(1, out(C1))).toBe("acked");
        w.counts.down = true;
        yield* w.run.begin(stack());
        expect(w.runsCounted.map(([k]) => k)).toEqual([key(1), key(2)]);
        expect(w.starts()).toEqual([`start ${rid(1)}`, `start ${rid(2)}`]);
      }),
  );

  it.effect(
    "is told whether its repo is private, counted and taken back: a stack that does not say is public",
    () =>
      Effect.gen(function* () {
        for (const isPrivate of [true, false, undefined]) {
          const w = world();
          const job = isPrivate === undefined ? stack() : { ...stack(), private: isPrivate };
          // The queue's own record of the job, as it began.
          w.jobs.set(ID, {
            spec: job,
            open: true,
            startedAt: 0,
            deadline: Number.MAX_SAFE_INTEGER,
          });
          yield* w.run.begin(job);
          yield* w.take(
            w.runner.delivery(
              rid(1),
              failure("Unfinished"),
              unfinished("unavailable", "credit balance is too low"),
              METERED,
            ),
          );
          expect(w.privately, `${isPrivate}`).toEqual([
            ["counted", isPrivate === true],
            ["takenBack", isPrivate === true],
          ]);
        }
      }),
  );

  it.effect("a layer's delivery whose take-back fails is left unacked, to come again", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      w.counts.backDown = true;
      const exit = yield* Effect.exit(
        w.take(
          w.runner.delivery(
            rid(1),
            failure("Unfinished"),
            unfinished("unavailable", "credit balance is too low"),
            METERED,
          ),
        ),
      );
      const acked = w.runner.calls.some((c) => c.startsWith(`ack ${rid(1)}`));
      expect([Exit.isFailure(exit) || exit.value !== "acked", acked]).toEqual([true, false]);
    }),
  );

  it.effect(
    "takes back the run of a layer whose agent the provider would not run, and that layer's alone",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        yield* w.deliver(1, out(C1));
        yield* w.take(
          w.runner.delivery(
            rid(2),
            failure("Unfinished"),
            unfinished("unavailable", "credit balance is too low"),
            METERED,
          ),
        );
        expect(w.takenBack).toEqual([[key(2), "not run"]]);
      }),
  );
});
