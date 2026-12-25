// A stack's fix and re-check, run from its record (`stackRun.ts`, `stackEnd.ts`): the Rust's `fix`
// and `recheck` of a stack's layer and their `restack` (`crates/mergepatrol/src/queue.rs`). The
// fix, or the re-check's commit, is only created, held at its layer's restack ref; the layers above
// go onto it, each from the head it sits on, its branch still there; then every branch moves in
// one update, the fixed one by its fix, unforced. The Rust's tests of it run a stack through real
// git (`queue/loop_tests/getting_ready.rs`); what of each is the run's is held here by its name.
//
// Unlike the Rust, on purpose: its fix moved the fixed layer's branch at once, so any ending short
// of the restack (a cancel, a failure, a push above) left that layer moved under layers that do not
// sit on it, which the next rebase of the stack refuses. Here nothing moves until every layer is
// ready, and an ending short of that moves nothing, the fix's work included.

import { describe, expect, it } from "@effect/vitest";
import { Trailers } from "@mergeloop/core";
import type { SandboxJob } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { SWITCHED_OFF } from "../src/contract.ts";
import { requesterIdOf } from "../src/request.ts";
import { GAVE_UP, RETITLED } from "../src/result.ts";
import { restackRef } from "../src/stack.ts";
import { C1, C2, C3, H1, H2, H3, ID, METERED, out, rid, stack, world } from "./stackWorld.ts";
import { failure, settings, TRUNK_SHA } from "./support.ts";

type World = ReturnType<typeof world>;
const sha = (c: string) => c.repeat(40);
const F1 = sha("f");
const BEFORE_FIX = { beforeFix: true, merge: false };
const ref = (pr: number) => restackRef(ID, pr);

/** A fix of layer `index` of the stack, its head and the layer below's as the queue read them. */
const fixOf = (index: number): SandboxJob => ({
  ...stack(),
  task: "fix",
  layer: index,
  head: [H1, H2, H3][index] as string,
  base: index === 0 ? TRUNK_SHA : ([H1, H2, H3][index - 1] as string),
  failures: [{ name: "ci", details: "1 failed" }],
});
const recheckOf = (index: number): SandboxJob => ({
  ...stack(),
  task: "recheck",
  layer: index,
  head: [H1, H2, H3][index] as string,
});

/** The run of `job` begun, the queue's job open. */
const begin = (w: World, job: SandboxJob) => {
  w.jobs.set(ID, { spec: job, open: true, startedAt: 0, deadline: Number.MAX_SAFE_INTEGER });
  return w.run.begin(job);
};
const told = (w: World) => w.finished.map(([, r]) => (r.kind === "event" ? r.event : r));
const branches = (w: World) => [1, 2, 3].map((n) => w.refs.get(`refs/heads/pr-${n}`));
/** The bottom on the trunk: its fix is no rebase. */
const ON_TRUNK = { upToDate: [`${TRUNK_SHA}..${H1}`] };
/** A re-check's commit on `head`, as the world's GitHub makes one. */
const recheckOn = (head: string) => `d${head.slice(1)}`;

describe("crates/mergepatrol/src/queue.rs fix and restack: a fix on a stack's layer", () => {
  it.effect("a_stack_s_lower_layer_is_fixed_off_the_lane_and_the_layer_above_goes_onto_it", () =>
    Effect.gen(function* () {
      const w = world(ON_TRUNK);
      yield* begin(w, fixOf(0));
      expect(w.runner.request(rid(1))).toMatchObject({
        task: "fix",
        expectedHead: H1,
        publishMode: "createOnly",
      });
      yield* w.deliver(1, out(F1));
      // Held at its restack ref; no branch moved.
      expect([branches(w), w.refs.get(ref(1))]).toEqual([[H1, H2, H3], F1]);
      // The layer above goes onto the fix by that ref, from the head it sits on, its branch there.
      expect(w.runner.request(rid(2))).toMatchObject({
        task: "rebase",
        trunkSha: F1,
        base: "pr-1",
        upstream: H1,
        baseSha: H1,
        ontoRef: ref(1),
        agent: true,
        // The fix only adds to the head: the layer above may merge it in, where the repo allows.
        update: "either",
      });
      yield* w.deliver(2, out(C2));
      // Two above the fix: from the head the branch below still holds; over a replay, no merge.
      expect(w.runner.request(rid(3))).toMatchObject({
        trunkSha: C2,
        upstream: H2,
        baseSha: H2,
        update: "rebase",
      });
      yield* w.deliver(3, out(C3));
      // Every branch at once: the fixed one by its fix, unforced; the replays forced.
      expect(w.updates).toEqual([
        [
          { branch: "pr-1", before: H1, after: F1, force: false },
          { branch: "pr-2", before: H2, after: C2, force: true },
          { branch: "pr-3", before: H3, after: C3, force: true },
        ],
      ]);
      expect(told(w)).toEqual([{ kind: "Fixed", head: C3, heads: [F1, C2, C3] }]);
      expect([branches(w), w.restacks()]).toEqual([[F1, C2, C3], []]);
      // What the fix spent is a fix's.
      expect(w.spent.map((s) => [s.pr, s.task])).toEqual([
        [1, "fix"],
        [2, "rebase"],
        [3, "rebase"],
      ]);
    }),
  );

  it.effect("in a repository that only rebases, the layer above a fix replays onto it", () =>
    Effect.gen(function* () {
      const w = world(ON_TRUNK);
      yield* begin(w, { ...fixOf(0), mergeMethods: ["rebase"] } as SandboxJob);
      yield* w.deliver(1, out(F1));
      expect(w.runner.request(rid(2))).toMatchObject({ trunkSha: F1, update: "rebase" });
    }),
  );

  it.effect("a fix on a ChatGPT login is asked so, the plan read as the fix starts", () =>
    Effect.gen(function* () {
      const w = world(ON_TRUNK);
      const job = { ...fixOf(0), settings: settings({ provider: "openai", model: "gpt-x" }) };
      w.onPlan(true);
      yield* begin(w, job as SandboxJob);
      expect(w.runner.request(rid(1))?.settings).toMatchObject({
        provider: "openai",
        onPlan: true,
      });
    }),
  );

  it.effect("a fix's delivery of an attempt before the runner's latest is not the fix", () =>
    Effect.gen(function* () {
      const w = world(ON_TRUNK);
      yield* begin(w, fixOf(0));
      const d = w.runner.delivery(rid(1), out(F1), null, null);
      expect(yield* w.run.delivered({ ...d, attempt: d.attempt - 1 })).toBe("ack");
      expect([w.records.get(ID)?.fixed, w.records.get(ID)?.inFlight?.layer]).toEqual([null, 1]);
    }),
  );

  it.effect(
    "a refused update after the fix, no branch moved by anyone: the error, nothing moved, no ref",
    () =>
      Effect.gen(function* () {
        const w = world(ON_TRUNK);
        yield* begin(w, fixOf(0));
        yield* w.deliver(1, out(F1));
        yield* w.deliver(2, out(C2));
        w.faults.push("refused");
        yield* w.deliver(3, out(C3));
        expect(told(w)).toEqual([
          {
            kind: "error",
            reason: "publishing failed: update refs: refused",
            agentUnavailable: null,
            heads: [H1, H2, H3],
          },
        ]);
        expect([w.updates, branches(w), w.restacks()]).toEqual([[], [H1, H2, H3], []]);
      }),
  );

  it.effect("a fix of the top layer is moved by the same one update, unforced, and is Fixed", () =>
    Effect.gen(function* () {
      const w = world();
      yield* begin(w, fixOf(2));
      yield* w.deliver(3, out(F1));
      expect(w.updates).toEqual([
        [
          { branch: "pr-1", before: H1, after: H1, force: false },
          { branch: "pr-2", before: H2, after: H2, force: false },
          { branch: "pr-3", before: H3, after: F1, force: false },
        ],
      ]);
      expect([told(w), w.starts(), w.restacks()]).toEqual([
        [{ kind: "Fixed", head: F1, heads: [H1, H2, F1] }],
        [`start ${rid(3)}`],
        [],
      ]);
    }),
  );

  it.effect("a fix that fails, or gives up, is the queue's as one PR's: nothing moved", () =>
    Effect.gen(function* () {
      const failed = world(ON_TRUNK);
      yield* begin(failed, fixOf(0));
      yield* failed.deliver(1, failure("Unfinished", "the tests still fail"));
      const gaveUp = world(ON_TRUNK);
      yield* begin(gaveUp, fixOf(0));
      const why = `${GAVE_UP}: nothing to change`;
      yield* gaveUp.deliver(1, failure("Unfinished", why));
      expect([told(failed), told(gaveUp)]).toEqual([
        [{ kind: "FixFailed", reason: "the tests still fail", heads: [H1, H2, H3] }],
        [{ kind: "FixGaveUp", reason: why, heads: [H1, H2, H3] }],
      ]);
      expect([failed.starts(), failed.updates, failed.restacks()]).toEqual([
        [`start ${rid(1)}`],
        [],
        [],
      ]);
    }),
  );

  it.effect(
    "a fix the platform ended, or whose agent was not to be had, is run again, as one PR's",
    () =>
      Effect.gen(function* () {
        const results = [];
        for (const ending of [failure("Lost", "the container was lost"), failure("BootFailed")]) {
          const w = world(ON_TRUNK);
          yield* begin(w, fixOf(0));
          yield* w.deliver(1, ending);
          results.push(...told(w));
        }
        const unavailable = world(ON_TRUNK);
        yield* begin(unavailable, fixOf(0));
        const ran = { outcome: { type: "unavailable", reason: "codex" }, events: [] } as const;
        yield* unavailable.take(
          unavailable.runner.delivery(rid(1), failure("Unfinished", "codex"), ran, METERED),
        );
        expect(results.map((r) => r.kind)).toEqual(["error", "error"]);
        // The agent not to be had is said so, for the queue to give the spend back.
        expect(told(unavailable)).toEqual([
          { kind: "error", reason: "codex", agentUnavailable: "codex", heads: [H1, H2, H3] },
        ]);
      }),
  );

  it.effect("a fix that proposes the layer's title sets it on that PR, and is Retitled", () =>
    Effect.gen(function* () {
      const w = world();
      yield* begin(w, fixOf(1));
      const why = `${RETITLED}feat: what the PR does`;
      yield* w.deliver(2, failure("Unfinished", why));
      expect([told(w), w.titles]).toEqual([
        [{ kind: "Retitled", heads: [H1, H2, H3] }],
        ["feat: what the PR does"],
      ]);
      expect(w.told).toContain("#2 retitled: feat: what the PR does");
    }),
  );

  it.effect(
    "a title proposed after the author pushed, the branch gone, or one GitHub would not take, is not set",
    () =>
      Effect.gen(function* () {
        const title = `${RETITLED}feat: what the PR does`;
        const pushed = world();
        yield* begin(pushed, fixOf(1));
        pushed.refs.set("refs/heads/pr-2", sha("7"));
        yield* pushed.deliver(2, failure("Unfinished", title));
        const gone = world();
        yield* begin(gone, fixOf(1));
        gone.refs.delete("refs/heads/pr-2");
        yield* gone.deliver(2, failure("Unfinished", title));
        const bad = world();
        yield* begin(bad, fixOf(1));
        const empty = `${RETITLED}   `;
        yield* bad.deliver(2, failure("Unfinished", empty));
        expect([told(pushed), told(gone), told(bad)]).toEqual([
          [{ kind: "HeadMoved" }],
          [{ kind: "HeadMoved" }],
          [
            {
              kind: "FixFailed",
              reason: "the agent proposed a title GitHub would not take:    ",
              heads: [H1, H2, H3],
            },
          ],
        ]);
        expect([pushed.titles, gone.titles, bad.titles]).toEqual([[], [], []]);
      }),
  );

  it.effect("a fixed layer, or the layer below it, pushed to before the run began: HeadMoved", () =>
    Effect.gen(function* () {
      const own = world();
      own.refs.set("refs/heads/pr-2", sha("7"));
      yield* begin(own, fixOf(1));
      const below = world();
      below.refs.set("refs/heads/pr-1", sha("7"));
      yield* begin(below, fixOf(1));
      for (const w of [own, below])
        expect([told(w), w.starts(), w.records.get(ID)?.phase]).toEqual([
          [{ kind: "HeadMoved" }],
          [],
          "done",
        ]);
      // Decided at once: its first record is its ending, written in one step.
      expect(own.log.filter((l) => l.startsWith("write"))[0]).toBe("write v1");
      // Nor is the trunk read: gone, it stops nothing.
      const noTrunk = world();
      noTrunk.refs.set("refs/heads/pr-2", sha("7"));
      noTrunk.refs.delete("refs/heads/main");
      yield* begin(noTrunk, fixOf(1));
      expect(told(noTrunk)).toEqual([{ kind: "HeadMoved" }]);
    }),
  );

  it.effect("a fix with no key for its agent fails before anything is asked", () =>
    Effect.gen(function* () {
      const w = world();
      w.noKey();
      yield* begin(w, fixOf(1));
      expect(w.starts()).toEqual([]);
      // On the heads it read as it began, as every result a stack's run makes.
      expect(told(w)).toMatchObject([{ kind: "FixFailed", heads: [H1, H2, H3] }]);
    }),
  );

  it.effect(
    "a delivery of another layer, another request, or a rebase, while a fix is awaited, is not the fix",
    () =>
      Effect.gen(function* () {
        const w = world(ON_TRUNK);
        yield* begin(w, fixOf(0));
        const d = w.runner.delivery(rid(1), out(F1), null, null);
        const others = [
          { ...d, who: { ...d.who, requesterId: rid(2) } },
          { ...d, digest: "another request" },
          { ...d, request: { ...d.request, task: "rebase" } } as typeof d,
        ];
        for (const other of others) expect(yield* w.run.delivered(other)).toBe("ack");
        expect([w.records.get(ID)?.progress.rebased, w.records.get(ID)?.fixed]).toEqual([[], null]);
        expect(w.starts()).toEqual([`start ${rid(1)}`]);
      }),
  );

  // Unlike the Rust, on purpose: `a_restack_that_fails_after_the_fix_leaves_the_stack_to_the_lane`
  // kept the fix on its branch for the lane to rebase onto. Here the fix never reached its branch,
  // and is dropped with the run: nothing moved, no ref left.
  it.effect(
    "a restack that fails after the fix drops the fix, differing from the Rust on purpose",
    () =>
      Effect.gen(function* () {
        const w = world(ON_TRUNK);
        yield* begin(w, fixOf(0));
        yield* w.deliver(1, out(F1));
        yield* w.deliver(2, out(C2));
        yield* w.deliver(3, failure("Rejected", "the agent broke"));
        expect(told(w)).toEqual([
          {
            kind: "RestackFailed",
            reason: "restacking after it: #3: the agent broke",
            heads: [H1, H2, H3],
          },
        ]);
        expect([w.updates, branches(w), w.restacks()]).toEqual([[], [H1, H2, H3], []]);
      }),
  );

  it.effect("a cancel after the fix moves nothing, and its ref goes", () =>
    Effect.gen(function* () {
      const w = world(ON_TRUNK);
      yield* begin(w, fixOf(0));
      yield* w.deliver(1, out(F1));
      yield* w.run.cancel(ID);
      expect([w.updates, branches(w), w.restacks(), w.records.get(ID)?.phase]).toEqual([
        [],
        [H1, H2, H3],
        [],
        "cancelled",
      ]);
    }),
  );

  it.effect(
    "a push to the fixed layer while the layers above restack: nothing moves, HeadMoved",
    () =>
      Effect.gen(function* () {
        const w = world(ON_TRUNK);
        yield* begin(w, fixOf(0));
        yield* w.deliver(1, out(F1));
        yield* w.deliver(2, out(C2));
        w.refs.set("refs/heads/pr-1", sha("7"));
        yield* w.deliver(3, out(C3));
        expect([w.updates, told(w)]).toEqual([[], [{ kind: "HeadMoved" }]]);
        expect(w.told).toContain("#1 head-moved: #1 was pushed to while its stack was rebased");
      }),
  );
});

// `fix_and_publish`: a fix of a stack's bottom behind its trunk is no fix: the whole stack is
// rebased onto the trunk first, each layer as a rebase before the fix, and its result the queue's.
describe("crates/mergepatrol/src/queue.rs fix_and_publish: a fix of a bottom behind its trunk", () => {
  const asBeforeFix = (pr: number) => requesterIdOf(ID, BEFORE_FIX, pr);

  it.effect("rebases the whole stack first, its agent resolving, and is Rebased", () =>
    Effect.gen(function* () {
      const w = world();
      yield* begin(w, fixOf(0));
      expect(w.runner.request(asBeforeFix(1))).toMatchObject({ task: "rebase", agent: true });
      yield* w.take(w.runner.delivery(asBeforeFix(1), out(F1), null, null));
      yield* w.take(w.runner.delivery(asBeforeFix(2), out(C2), null, null));
      yield* w.take(w.runner.delivery(asBeforeFix(3), out(C3), null, null));
      expect(told(w)).toEqual([
        { kind: "Rebased", head: C3, base: TRUNK_SHA, heads: [F1, C2, C3] },
      ]);
      expect(w.updates).toHaveLength(1);
    }),
  );

  it.effect("is behind before the key is asked for: no key does not stop the rebase", () =>
    Effect.gen(function* () {
      const w = world();
      w.noKey();
      yield* begin(w, fixOf(0));
      expect([told(w), w.starts()]).toEqual([[], [`start ${asBeforeFix(1)}`]]);
    }),
  );

  it.effect("a history unrelated to the trunk is behind it, as a rebase's start reads it", () =>
    Effect.gen(function* () {
      const w = world({ unrelated: [`${TRUNK_SHA}..${H1}`] });
      yield* begin(w, fixOf(0));
      expect(w.starts()).toEqual([`start ${asBeforeFix(1)}`]);
    }),
  );

  it.effect("a layer that fails it is RestackFailed, saying so and naming the layer", () =>
    Effect.gen(function* () {
      const w = world();
      yield* begin(w, fixOf(0));
      yield* w.take(w.runner.delivery(asBeforeFix(1), out(F1), null, null));
      yield* w.take(
        w.runner.delivery(asBeforeFix(2), failure("Rejected", "the agent broke"), null, null),
      );
      expect(told(w)).toEqual([
        {
          kind: "RestackFailed",
          reason: "rebasing onto `main` before the fix: #2: the agent broke",
          heads: [H1, H2, H3],
        },
      ]);
    }),
  );
});

// The Rust's `recheck` pushed the re-check's commit on its layer, then restacked the layers above
// onto it, as after a fix. Here the commit is only created, held at the layer's ref, and moves with
// every layer.
describe("crates/mergepatrol/src/queue.rs recheck and restack: a re-check of a stack's layer", () => {
  it.effect("creates its commit, the layers above go onto it, and every branch moves at once", () =>
    Effect.gen(function* () {
      const w = world();
      yield* begin(w, recheckOf(1));
      const r = recheckOn(H2);
      expect([branches(w), w.refs.get(ref(2))]).toEqual([[H1, H2, H3], r]);
      // Of the head's own tree, on the head alone, with the re-check's message.
      expect(w.made.get(r)).toEqual({
        parents: [H2],
        tree: `tree of ${H2}`,
        message: Trailers.RECHECK_MESSAGE,
      });
      expect(w.runner.request(rid(3))).toMatchObject({
        trunkSha: r,
        upstream: H2,
        baseSha: H2,
        ontoRef: ref(2),
      });
      yield* w.deliver(3, out(C3));
      expect(told(w)).toEqual([{ kind: "Fixed", head: C3, heads: [H1, recheckOn(H2), C3] }]);
      expect(w.updates[0]?.map((m) => [m.before, m.after, m.force])).toEqual([
        [H1, H1, false],
        [H2, r, false],
        [H3, C3, true],
      ]);
    }),
  );

  it.effect("a layer pushed to before the re-check: HeadMoved, no commit made", () =>
    Effect.gen(function* () {
      const w = world();
      w.refs.set("refs/heads/pr-2", sha("7"));
      yield* begin(w, recheckOf(1));
      expect([told(w), w.log.filter((l) => l === "create commit")]).toEqual([
        [{ kind: "HeadMoved" }],
        [],
      ]);
    }),
  );

  it.effect("a step that dies after its commit makes another, which alone the run holds", () =>
    Effect.gen(function* () {
      const w = world();
      w.jobs.set(ID, {
        spec: recheckOf(2),
        open: true,
        startedAt: 0,
        deadline: Number.MAX_SAFE_INTEGER,
      });
      w.killWhen((what) => what === "create commit");
      yield* Effect.exit(w.run.begin(recheckOf(2)));
      expect(w.restacks()).toEqual([]);
      yield* w.run.sweep(ID);
      expect(w.log.filter((l) => l === "create commit")).toHaveLength(2);
      expect(told(w)).toEqual([
        { kind: "Fixed", head: recheckOn(H3), heads: [H1, H2, recheckOn(H3)] },
      ]);
      expect(branches(w)).toEqual([H1, H2, recheckOn(H3)]);
    }),
  );
});

describe("a stack's fix and re-check and the fair-use count of their runs", () => {
  /** The run of `job` begun: how many layers were asked before each run counted. */
  const counting = (w: World, job: SandboxJob) => {
    w.jobs.set(ID, { spec: job, open: true, startedAt: 0, deadline: Number.MAX_SAFE_INTEGER });
    return Effect.as(
      w.run.begin(job),
      Effect.sync(() => w.runsCounted.map(([, before]) => before)),
    ).pipe(Effect.flatten);
  };

  it.effect(
    "a fix, a rebase before it and a lower layer's re-check count their first run just before it is asked",
    () =>
      Effect.gen(function* () {
        for (const [w, job] of [
          [world(ON_TRUNK), fixOf(1)],
          [world(), fixOf(0)],
          [world(), recheckOf(1)],
        ] as const) {
          expect(yield* counting(w, job)).toEqual([0]);
          expect(w.starts()).not.toEqual([]);
        }
      }),
  );

  it.effect("a lower layer's re-check whose head's tree cannot be read is never counted", () =>
    Effect.gen(function* () {
      const w = world({ treeless: true });
      w.jobs.set(ID, {
        spec: recheckOf(1),
        open: true,
        startedAt: 0,
        deadline: Number.MAX_SAFE_INTEGER,
      });
      const exit = yield* Effect.exit(w.run.begin(recheckOf(1)));
      expect(Exit.isFailure(exit)).toBe(true);
      expect([w.runsCounted, w.starts()]).toEqual([[], []]);
    }),
  );

  it.effect("a top layer's re-check, a fix with no key and a head moved are never counted", () =>
    Effect.gen(function* () {
      const top = world();
      expect(yield* counting(top, recheckOf(2))).toEqual([]);
      expect(told(top).map((e) => e.kind)).toEqual(["Fixed"]);
      const noKey = world();
      noKey.noKey();
      expect(yield* counting(noKey, fixOf(1))).toEqual([]);
      const moved = world();
      moved.refs.set("refs/heads/pr-2", sha("7"));
      expect(yield* counting(moved, fixOf(1))).toEqual([]);
      for (const w of [top, noKey, moved]) expect(w.starts()).toEqual([]);
    }),
  );
});

// The Rust's `still_queued` before a publish beside the lane: a stack whose fix ran beside the
// lane, which left the queue as it ran, has nothing of it moved.
describe("a stack's fix beside the lane", () => {
  const beside = (job: SandboxJob): SandboxJob =>
    ({
      ...(job as object),
      asked: {
        trunk: "main",
        hold: { kind: "prep_fixing" },
        work: { kind: "fix", layer: 0, failed: ["ci"] },
        heads: [H1, H2, H3],
      },
    }) as unknown as SandboxJob;

  // As the queue judges it still queued (`GettingReady.stillAsAsked`), read as the run's last
  // layer ends: any change of these, and nothing moves.
  const changes: ReadonlyArray<readonly [string, (q: World["queue"]) => void]> = [
    [
      "closed",
      (q) => {
        q.left = true;
      },
    ],
    ["its bottom unlabeled", (q) => void q.unlabeled.add(1)],
    ["a layer above unlabeled", (q) => void q.unlabeled.add(3)],
    ["its bottom retargeted", (q) => void q.bases.set(1, "release")],
    ["a layer above retargeted", (q) => void q.bases.set(3, "pr-1")],
    ["a layer out of the stack", (q) => void q.unstacked.add(2)],
    [
      "reshaped",
      (q) => {
        q.layers = [1, 2];
      },
    ],
    ["a layer gone", (q) => void q.gone.add(2)],
  ];
  for (const [what, change] of changes)
    it.effect(`whose stack left the queue as it ran moves no branch: ${what}`, () =>
      Effect.gen(function* () {
        const w = world(ON_TRUNK);
        yield* begin(w, beside(fixOf(0)));
        yield* w.deliver(1, out(F1));
        yield* w.deliver(2, out(C2));
        change(w.queue);
        yield* w.deliver(3, out(C3));
        expect(w.updates).toEqual([]);
        expect(branches(w)).toEqual([H1, H2, H3]);
        expect(told(w)).toEqual([{ kind: "HeadMoved" }]);
      }),
    );

  it.effect("whose stack left the queue as it ran sets no title it proposed", () =>
    Effect.gen(function* () {
      const w = world();
      yield* begin(w, beside(fixOf(1)));
      w.queue.left = true;
      yield* w.deliver(2, failure("Unfinished", `${RETITLED}feat: what the PR does`));
      expect(w.titles).toEqual([]);
      expect(told(w)).toEqual([{ kind: "HeadMoved" }]);
    }),
  );

  it.effect("still queued moves its branches as one in the lane does", () =>
    Effect.gen(function* () {
      const w = world(ON_TRUNK);
      yield* begin(w, beside(fixOf(0)));
      yield* w.deliver(1, out(F1));
      yield* w.deliver(2, out(C2));
      yield* w.deliver(3, out(C3));
      expect(w.updates).toHaveLength(1);
      expect(told(w)).toEqual([{ kind: "Fixed", head: C3, heads: [F1, C2, C3] }]);
    }),
  );
});

describe("a fix or a re-check of a stack's layer, the sandbox switched off", () => {
  it.effect(
    "makes no ref for a layer about to be asked, though it was noted, and ends the run",
    () =>
      Effect.gen(function* () {
        // The bottom up to date, kept: the next layer's ref noted, and the step dies as it is made.
        const w = world(ON_TRUNK);
        w.killWhen((what) => what.startsWith("create"));
        yield* Effect.exit(begin(w, stack()));
        const creates = w.log.filter((l) => l.startsWith("create")).length;
        expect(creates).toBe(1);
        w.switched(false);
        yield* Effect.exit(w.run.begin(stack()));
        expect(w.log.filter((l) => l.startsWith("create"))).toHaveLength(creates);
        expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([]);
        expect(JSON.stringify(w.finished[0])).toContain(SWITCHED_OFF);
        expect([w.restacks(), yield* w.owing]).toEqual([[], []]);
      }),
  );

  it.effect("asks every ref it noted to go as it ends at a later layer, made or not", () =>
    Effect.gen(function* () {
      const w = world();
      yield* begin(w, stack());
      yield* w.deliver(1, out(C1));
      expect(w.restacks()).toEqual([ref(1)]);
      w.switched(false);
      yield* w.deliver(2, out(C2));
      expect(w.log.filter((l) => l === `create ${ref(2)}`)).toEqual([]);
      // The second layer's ref was noted and never made: asked to go all the same, as a step that
      // died after GitHub made it would have left it.
      expect(w.log.filter((l) => l.startsWith("delete")).sort()).toEqual([
        `delete ${ref(1)}`,
        `delete ${ref(2)}`,
      ]);
      expect([w.restacks(), yield* w.owing]).toEqual([[], []]);
    }),
  );

  it.effect(
    "finishes a stack whose last layer delivers while switched off: its branches move",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* begin(w, stack());
        yield* w.deliver(1, out(C1));
        yield* w.deliver(2, out(C2));
        w.switched(false);
        yield* w.deliver(3, out(C3));
        expect(branches(w)).toEqual([C1, C2, C3]);
        expect(told(w)).toEqual([
          { kind: "Rebased", head: C3, base: TRUNK_SHA, heads: [C1, C2, C3] },
        ]);
      }),
  );

  it.effect(
    "stops a layer the runner holds whose answer was lost, and keeps the stop until it stopped",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.runner.answersLost = true;
        yield* Effect.exit(begin(w, stack()));
        w.runner.answersLost = false;
        expect(w.records.get(ID)?.inFlight?.asked).toBe(false);
        w.switched(false);
        yield* Effect.exit(w.run.begin(stack()));
        expect(w.runner.calls).toContain(`cancel ${rid(1)}`);
        expect(w.records.get(ID)?.stop).toMatchObject({ layer: 1 });
        w.runner.delivery(rid(1), failure("Cancelled"));
        yield* w.run.sweep(ID);
        expect([w.records.get(ID)?.stop, yield* w.owing]).toEqual([null, []]);
      }),
  );

  it.effect("ends a layer whose replay ran out of time: no merge of its base noted or asked", () =>
    Effect.gen(function* () {
      const w = world();
      yield* begin(w, stack());
      w.switched(false);
      yield* w.deliver(1, failure("DeadlineExceeded", "the rebase ran out of time"));
      expect(w.recorded.filter((k) => k.endsWith(":again"))).toEqual([]);
      expect(w.runner.calls.filter((c) => c.includes("merge"))).toEqual([]);
      expect(w.finished.map(([, result]) => result)).toEqual([
        expect.objectContaining({ kind: "error", reason: "#1: the rebase ran out of time" }),
      ]);
      expect([w.restacks(), yield* w.owing]).toEqual([[], []]);
    }),
  );

  it.effect("makes no re-check commit, nor any ref, and ends the run saying why", () =>
    Effect.gen(function* () {
      const w = world();
      w.switched(false);
      yield* begin(w, recheckOf(1));
      expect(w.made.size).toBe(0);
      // Ended at the re-checked layer, #2, as the PR is told.
      expect(JSON.stringify(w.finished[0])).toContain(`#2: ${SWITCHED_OFF}`);
      expect(w.restacks()).toEqual([]);
      expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([]);
      expect(w.finished).toHaveLength(1);
      expect(JSON.stringify(w.finished[0])).toContain(SWITCHED_OFF);
      expect(yield* w.owing).toEqual([]);
    }),
  );

  it.effect(
    "between a rebase's layers: no ref made for the next, which is not asked; the run ends",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* begin(w, stack());
        w.switched(false);
        yield* w.deliver(1, out(C1));
        // Nothing made. The delivered layer's ref was noted, so it is asked to go: gone already.
        expect(w.log.filter((l) => l.startsWith("create"))).toEqual([]);
        expect(w.log.filter((l) => l.startsWith("delete"))).toEqual([`delete ${ref(1)}`]);
        expect(w.runner.calls.filter((c) => c.startsWith(`start ${rid(2)}`))).toEqual([]);
        expect(JSON.stringify(w.finished[0])).toContain(SWITCHED_OFF);
        expect([w.restacks(), yield* w.owing]).toEqual([[], []]);
      }),
  );

  it.effect("makes no re-check commit on the top layer either, nothing above it to ask", () =>
    Effect.gen(function* () {
      const w = world();
      w.switched(false);
      yield* begin(w, recheckOf(2));
      expect([w.made.size, w.restacks()]).toEqual([0, []]);
      expect(JSON.stringify(w.finished[0])).toContain(SWITCHED_OFF);
    }),
  );

  it.effect("asks no fix of its layer, and ends the run saying why", () =>
    Effect.gen(function* () {
      const w = world(ON_TRUNK);
      w.switched(false);
      yield* begin(w, fixOf(0));
      expect([w.runner.calls.filter((c) => c.startsWith("start")), w.restacks()]).toEqual([[], []]);
      expect(JSON.stringify(w.finished[0])).toContain(SWITCHED_OFF);
    }),
  );
});
