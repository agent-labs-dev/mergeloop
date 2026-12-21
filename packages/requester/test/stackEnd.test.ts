// How a stack's run ends (`stackEnd.ts`): the end of the Rust's `rebase_and_publish` for a stack
// (`crates/mergepatrol/src/queue.rs`). Its tests run a stack through real git
// (`queue/loop_tests/getting_ready.rs`); what of each is the move and the ending is held here by its
// name, through the run's world, the branches moved by its fake GitHub's atomic update.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { fixRequest, requesterIdOf } from "../src/request.ts";
import { GAVE_UP } from "../src/result.ts";
import { restackRef } from "../src/stack.ts";
import { afterRefused, failedOf, movesOf, rebasedOf } from "../src/stackEnd.ts";
import type { StackOutcome } from "../src/stackMachine.ts";

type Failed = Extract<StackOutcome, { readonly kind: "failed" }>;

import { C1, C2, C3, H1, H2, H3, ID, out, rid, stack, world } from "./stackWorld.ts";
import {
  delivered,
  failure,
  fixJob,
  PLACE,
  rebaseJob,
  rebaseOf,
  TRUNK_SHA,
  unfinished,
} from "./support.ts";

const ref3 = restackRef(ID, 3);
const branch = (w: ReturnType<typeof world>, n: number) => w.refs.get(`refs/heads/pr-${n}`);
const rebased = (head: string, heads: ReadonlyArray<string> = [C1, C2, C3]) => ({
  kind: "event",
  event: { kind: "Rebased", head, base: TRUNK_SHA, heads },
});

describe("crates/mergepatrol/src/queue.rs rebase_and_publish: a stack's branches, moved together", () => {
  it.effect("a stack already up to date writes nothing, and is Rebased at its top's head", () =>
    Effect.gen(function* () {
      const w = world({ upToDate: [`${TRUNK_SHA}..${H1}`, `${H1}..${H2}`, `${H2}..${H3}`] });
      yield* w.run.begin(stack());
      expect([w.updates, w.finished]).toEqual([[], [[ID, rebased(H3, [H1, H2, H3])]]]);
      expect(w.log.filter((l) => l.startsWith("create") || l.startsWith("delete"))).toEqual([]);
    }),
  );

  it.effect("an update refused over a layer kept as it was is not read as done", () =>
    Effect.gen(function* () {
      const w = world({ upToDate: [`${TRUNK_SHA}..${H1}`] });
      yield* w.run.begin(stack());
      yield* w.deliver(2, out(C2));
      w.faults.push("refused");
      yield* w.deliver(3, out(C3));
      // The kept layer is at its commit, the others are not: not moved, so not Rebased.
      expect([branch(w, 1), branch(w, 2), branch(w, 3)]).toEqual([H1, H2, H3]);
      expect(w.finished.map(([, r]) => r.kind)).toEqual(["error"]);
    }),
  );

  it.effect("each branch is leased on its head as the run read it, not as the job named it", () =>
    Effect.gen(function* () {
      const w = world();
      // The author pushed to #2 after the queue read it, before the run began: the run reads it.
      const pushed = "7".repeat(40);
      w.refs.set("refs/heads/pr-2", pushed);
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      yield* w.deliver(3, out(C3));
      expect(w.updates[0]?.map((m) => m.before)).toEqual([H1, pushed, H3]);
      expect(w.finished).toEqual([[ID, rebased(C3)]]);
    }),
  );

  it.effect("a layer's branch gone before the move: the queue is told the update failed", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      w.refs.delete("refs/heads/pr-2");
      yield* w.deliver(3, out(C3));
      expect(w.finished.map(([, r]) => r.kind)).toEqual(["error"]);
      expect([w.records.get(ID)?.phase, w.restacks()]).toEqual(["done", []]);
    }),
  );

  // `a_layer_over_a_merged_one_may_merge_too`: a layer that merged its base in moves unforced,
  // as a branch that forbids force-pushes takes it.
  it.effect("a_layer_over_a_merged_one_may_merge_too", () =>
    Effect.gen(function* () {
      const w = world({ upToDate: [`${TRUNK_SHA}..${H1}`], merges: [C2] });
      yield* w.run.begin(stack());
      yield* w.deliver(2, out(C2));
      yield* w.deliver(3, out(C3));
      expect(w.updates).toEqual([
        [
          { branch: "pr-1", before: H1, after: H1, force: false },
          { branch: "pr-2", before: H2, after: C2, force: false },
          { branch: "pr-3", before: H3, after: C3, force: true },
        ],
      ]);
      expect([branch(w, 1), branch(w, 2), branch(w, 3)]).toEqual([H1, C2, C3]);
      expect(w.finished).toEqual([[ID, rebased(C3, [H1, C2, C3])]]);
    }),
  );

  it.effect("the restack refs are deleted only once the move is known done", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      w.faults.push("limited");
      // Rate limited: nothing told, every ref kept, the telling owed for the run's next step.
      yield* Effect.exit(w.deliver(3, out(C3)));
      expect([w.finished, w.restacks().length, w.records.get(ID)?.phase]).toEqual([
        [],
        3,
        "ending",
      ]);
      yield* w.run.sweep(ID);
      const at = (l: string) => w.log.indexOf(l);
      expect(at("update branches")).toBeGreaterThan(-1);
      expect(w.log.findIndex((l) => l.startsWith("delete"))).toBeGreaterThan(at(`finished ${ID}`));
      expect([w.finished, w.restacks()]).toEqual([[[ID, rebased(C3)]], []]);
    }),
  );

  it.effect("an update that spends the call's budget is told nothing, every ref kept", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      w.faults.push("budget");
      yield* Effect.exit(w.deliver(3, out(C3)));
      expect([w.finished, w.restacks().length, w.records.get(ID)?.phase]).toEqual([
        [],
        3,
        "ending",
      ]);
    }),
  );

  it.effect("an update whose answer was lost reads the branches at the run's commits: done", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      w.faults.push("lost");
      yield* w.deliver(3, out(C3));
      expect([w.updates.length, w.finished]).toEqual([1, [[ID, rebased(C3)]]]);
    }),
  );

  it.effect("an update refused, the branches as they were, is an error the queue runs again", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      w.faults.push("refused");
      yield* w.deliver(3, out(C3));
      expect([branch(w, 1), branch(w, 3)]).toEqual([H1, H3]);
      expect(w.finished).toEqual([
        [
          ID,
          {
            kind: "error",
            reason: "publishing failed: update refs: refused",
            agentUnavailable: null,
            heads: [H1, H2, H3],
          },
        ],
      ]);
      expect([w.records.get(ID)?.phase, w.restacks()]).toEqual(["done", []]);
    }),
  );

  for (const [what, pushed, kept] of [
    ["a replayed layer", 2, []],
    ["a layer kept as it was", 1, [`${TRUNK_SHA}..${H1}`]],
  ] as const)
    it.effect(`${what} pushed to while the stack was rebased: nothing moves, HeadMoved`, () =>
      Effect.gen(function* () {
        const w = world({ upToDate: kept });
        yield* w.run.begin(stack());
        if (kept.length === 0) yield* w.deliver(1, out(C1));
        yield* w.deliver(2, out(C2));
        w.refs.set(`refs/heads/pr-${pushed}`, "9".repeat(40));
        yield* w.deliver(3, out(C3));
        expect([w.updates, branch(w, 3)]).toEqual([[], H3]);
        expect(w.finished).toEqual([[ID, { kind: "event", event: { kind: "HeadMoved" } }]]);
        // The layer pushed to is named on its PR.
        expect(w.told).toContain(
          `#${pushed} head-moved: #${pushed} was pushed to while its stack was rebased`,
        );
        expect(w.restacks()).toEqual([]);
      }),
    );

  it.effect("a job the queue closes during the step's last layer: no branch moves", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      // Closed outside the lock, after the step read it open, before the move.
      w.closeWhen((what) => what === `create ${ref3}`);
      yield* w.deliver(3, out(C3));
      expect([w.updates, w.finished, w.records.get(ID)?.phase]).toEqual([[], [], "cancelled"]);
      expect([branch(w, 1), branch(w, 3), w.restacks()]).toEqual([H1, H3, []]);
    }),
  );

  it.effect("a job closed after the branches moved, before the telling, is told nothing", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      yield* w.deliver(2, out(C2));
      w.failTells(1);
      yield* Effect.exit(w.deliver(3, out(C3)));
      // The branches moved; the queue closes the job before it is told: told no more.
      const j = w.jobs.get(ID);
      if (j !== undefined) w.jobs.set(ID, { ...j, open: false });
      const before = w.updates.length;
      yield* w.run.sweep(ID);
      expect([w.updates.length - before, w.finished, w.records.get(ID)?.phase]).toEqual([
        0,
        [],
        "cancelled",
      ]);
      expect(w.restacks()).toEqual([]);
    }),
  );
});

describe("crates/mergepatrol/src/queue.rs rebase_and_publish: a stack's ending, named", () => {
  const job = stack();
  const created = (moved: Array<number>, merged: Array<number>) =>
    ({
      kind: "created",
      trunkSha: TRUNK_SHA,
      heads: [H1, H2, H3],
      progress: { rebased: [C1, C2, C3], moved, merged },
      resolved: [],
      fixed: null,
    }) as const;
  const failedAt = (
    ending: Parameters<typeof delivered>[1],
    agent = true,
    ran: Parameters<typeof delivered>[2] = null,
  ): Failed => {
    const d = delivered(rebaseOf(rebaseJob()), ending, ran);
    return {
      kind: "failed",
      index: 1,
      heads: [H1, H2, H3],
      delivery: {
        ...d,
        who: { ...d.who, requesterId: rid(2) },
        request: { ...d.request, agent, update: "rebase" },
      },
      reason: "",
      fixed: null,
    };
  };

  // The Rust's `restack` after a fix or a re-check: `Fixed` at the top's head; a layer above that
  // fails is `RestackFailed`, said so. Unlike the Rust, on purpose, on the heads the run found:
  // the fix never reached its branch.
  it("after a fix: Fixed at the top's head, the fixed layer moved unforced", () => {
    const o = { ...created([0, 1], [0]), fixed: { index: 0, sha: C1 } };
    expect(rebasedOf(o)).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: C3, heads: [C1, C2, C3] },
    });
    expect(movesOf(job, o).map((m) => [m.before, m.after, m.force])).toEqual([
      [H1, C1, false],
      [H2, C2, true],
      [H3, C3, false],
    ]);
  });

  it("a refused update after a fix, no branch moved by anyone, is not done: nothing moved", () => {
    const o = { ...created([0, 1], [0]), fixed: { index: 0, sha: C1 } };
    expect(afterRefused(o, [H1, H2, H3])).toEqual({ kind: "unmoved" });
    expect(afterRefused(o, [C1, C2, C3])).toEqual({ kind: "done" });
  });

  it("a restack's failure after a fix is RestackFailed, naming its layer, nothing moved", () => {
    const o = { ...failedAt(failure("Rejected", "the agent broke")), fixed: { index: 0, sha: C1 } };
    expect(failedOf(job, o)).toEqual({
      kind: "event",
      event: {
        kind: "RestackFailed",
        reason: "restacking after it: #2: the agent broke",
        heads: [H1, H2, H3],
      },
    });
  });

  it("a rebase before a fix that fails is RestackFailed, saying so and naming its layer", () => {
    const o = failedAt(failure("Rejected", "the agent broke"));
    const before = {
      ...o,
      delivery: {
        ...(o.delivery as NonNullable<Failed["delivery"]>),
        who: {
          ...(o.delivery as NonNullable<Failed["delivery"]>).who,
          requesterId: requesterIdOf(ID, { beforeFix: true, merge: false }, 2),
        },
      },
    };
    expect(failedOf(job, before)).toEqual({
      kind: "event",
      event: {
        kind: "RestackFailed",
        reason: "rebasing onto `main` before the fix: #2: the agent broke",
        heads: [H1, H2, H3],
      },
    });
  });

  it("forces only a replayed layer; a merged or kept one is leased all the same", () => {
    expect(movesOf(job, created([0, 1], [1])).map((m) => m.force)).toEqual([true, false, false]);
    expect(rebasedOf(created([0], []))).toEqual(rebased(C3));
  });

  it("a layer's failure names its layer once, on the heads the run found", () => {
    expect(failedOf(job, failedAt(failure("Rejected", "the agent broke")))).toEqual({
      kind: "event",
      event: { kind: "RebaseFailed", reason: "#2: the agent broke", heads: [H1, H2, H3] },
    });
    const notOn = "#2 does not sit on the layer below as it is now: restack it";
    expect(failedOf(job, failedAt(failure("Rejected", notOn)))).toMatchObject({
      event: { reason: notOn },
    });
  });

  it("a fix's failure, or give-up, is of the heads the stack's run read", () => {
    const d = delivered(
      fixRequest(PLACE, fixJob(), false),
      failure("Unfinished"),
      unfinished("failed", `${GAVE_UP}: a flaky test`),
    );
    const o: Failed = {
      kind: "failed",
      index: 1,
      heads: [H1, H2, H3],
      delivery: { ...d, who: { ...d.who, requesterId: rid(2) } },
      reason: "",
      fixed: null,
    };
    expect(failedOf(job, o)).toMatchObject({
      event: { kind: "FixGaveUp", heads: [H1, H2, H3] },
    });
  });

  it("a conflict left is the stack's; a moved head, HeadMoved; the platform's, run again", () => {
    expect(failedOf(job, failedAt(failure("Conflict", "it conflicts"), false))).toEqual({
      kind: "event",
      // On the heads the stack's run read as it began.
      event: { kind: "RebaseConflict", heads: [H1, H2, H3] },
    });
    expect(failedOf(job, failedAt(failure("HeadMoved")))).toEqual({
      kind: "event",
      event: { kind: "HeadMoved" },
    });
    expect(failedOf(job, failedAt(failure("Lost", "the container was lost")))).toMatchObject({
      kind: "error",
      heads: [H1, H2, H3],
    });
    const unavailable = { outcome: { type: "unavailable", reason: "codex" }, events: [] } as const;
    expect(failedOf(job, failedAt(failure("Unfinished", "codex"), true, unavailable))).toEqual({
      kind: "error",
      reason: "codex",
      agentUnavailable: "codex",
      heads: [H1, H2, H3],
    });
  });

  // Only where no job starts: a stack's run asks such a layer again as a merge otherwise.
  it("a layer's replay that ran out of time, no merge asked, is an error naming its layer and no merge", () => {
    const timed = failedAt(failure("DeadlineExceeded", "the job ran out of time"));
    const o: Failed = {
      ...timed,
      delivery:
        timed.delivery === null
          ? null
          : { ...timed.delivery, request: { ...timed.delivery.request, update: "either" } },
    };
    expect(failedOf(job, o)).toEqual({
      kind: "error",
      reason: "#2: the job ran out of time",
      agentUnavailable: null,
      heads: [H1, H2, H3],
    });
  });

  it("a layer whose name another request held is run again, its layer named", () => {
    const o: Failed = {
      kind: "failed",
      index: 2,
      heads: [H1, H2, H3],
      delivery: null,
      reason: "the job runner holds another request under the layer's name",
      fixed: null,
    };
    expect(failedOf(job, o)).toEqual({
      kind: "error",
      reason: "#3: the job runner holds another request under the layer's name",
      agentUnavailable: null,
      heads: [H1, H2, H3],
    });
  });
});
