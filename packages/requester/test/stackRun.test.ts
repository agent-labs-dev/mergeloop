// A stack's rebase run from its record (`stackRun.ts`): each step alone under its run's lock,
// writing its transition, then making what the record owes true in order. Over the queue's front
// and the requester's fake runner; each delivery through the consumer.
import { describe, expect, it } from "@effect/vitest";
import { NotPorted } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { make as makeAdapter } from "../src/adapter.ts";
import { memoryJobLock } from "../src/jobLock.ts";
import { FIRST, layerRowAttempt } from "../src/request.ts";
import { restackRef } from "../src/stack.ts";
import { FakeRunner } from "./fakeRunner.ts";
import {
  C1,
  C2,
  C3,
  H1,
  H2,
  H3,
  ID,
  out,
  REPO,
  rid,
  stack,
  untagged,
  world,
} from "./stackWorld.ts";
import { PLACE, TRUNK_SHA } from "./support.ts";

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
          [ID, { kind: "event", event: { kind: "Rebased", head: C3, base: TRUNK_SHA } }],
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

  it.effect("a top layer already on its base gets no job, and a ref at its head", () =>
    Effect.gen(function* () {
      const w = world({ upToDate: [`${C2}..${H3}`] });
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      expect(w.log.filter((l) => l.startsWith("create"))).toEqual([
        `create ${ref(1)}`,
        `create ${ref(2)}`,
        `create ${ref(3)}`,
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

  it.effect("each layer's spend under its own key, the stack's job's", () =>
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
        [1, 2, 3].map((pr) => [ID, pr, layerRowAttempt(pr, FIRST, 1)]),
      );
    }),
  );
});

describe("a stack still starts nothing for real", () => {
  it.effect("the adapter refuses a stack's job and leaves a layer's delivery", () =>
    Effect.gen(function* () {
      const fake = new FakeRunner();
      const nothing = () => Effect.die("never asked");
      const adapter = makeAdapter({
        place: PLACE,
        repo: REPO,
        repoNodeId: Effect.succeed("R"),
        runner: fake.port,
        lock: memoryJobLock(),
        github: {
          behind: nothing,
          branchRules: nothing,
          branchSha: nothing,
          commitTree: nothing,
          commit: nothing,
        },
        gitData: { createCommit: nothing, forceUpdateBranch: nothing, setTitle: nothing },
        onPlan: nothing,
        hasKey: nothing,
        job: nothing,
        finished: nothing,
        extended: nothing,
        history: { record: nothing, spent: nothing },
      });
      expect(yield* Effect.exit(adapter.sandbox.start(stack()))).toEqual(
        Exit.fail(new NotPorted({ feature: "sandbox", where: "a stack's job" })),
      );
      expect(fake.calls).toEqual([]);
      const w = world();
      yield* w.run.begin(stack());
      yield* fake.port.start(untagged(w.runner.request(rid(1))));
      const d = fake.delivery(rid(1), out(C1));
      expect([yield* adapter.delivered(d), adapter.started(d.who)]).toEqual(["leave", false]);
    }),
  );
});
