// A stack's layer that ran out of time, and the time the queue gives a stack's run
// (`stackRun.ts`): the Rust's `rebase_layers` (`crates/mergepatrol/src/queue.rs`) asked a layer
// whose replay ran out of time again as a merge of its base, while the layer may merge. Its test
// of it runs one PR through real git (`queue/loop_tests/getting_ready.rs`); a stack's layer is held
// here by the same name.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { JOB_WAIT_MS } from "../src/adapter.ts";
import { requesterIdOf } from "../src/request.ts";
import { C1, C2, C3, H1, H2, H3, ID, out, rid, stack, world } from "./stackWorld.ts";
import { failure, settings, TRUNK_SHA } from "./support.ts";

const MERGE = { beforeFix: false, merge: true };
const asMerge = (pr: number) => requesterIdOf(ID, MERGE, pr);
const TIMED_OUT = failure("DeadlineExceeded", "the job ran out of time");

describe("crates/mergepatrol/src/queue.rs rebase_layers: a layer's replay that runs out of time", () => {
  it.effect("a_rebase_that_runs_out_of_time_merges_the_trunk_in_instead", () =>
    Effect.gen(function* () {
      const w = world({ merges: [C1] });
      yield* w.run.begin(stack());
      expect(w.runner.request(rid(1))).toMatchObject({ update: "either" });
      expect(yield* w.deliver(1, TIMED_OUT)).toBe("acked");
      // The same layer, onto the same commits, as a merge of its base, under its own name.
      expect(w.starts()).toEqual([`start ${rid(1)}`, `start ${asMerge(1)}`]);
      expect(w.runner.request(asMerge(1))).toMatchObject({
        update: "merge",
        trunkSha: TRUNK_SHA,
        expectedHead: H1,
      });
      expect(w.told).toContain(
        "#1 merging-base: the job ran out of time: merging `main` in instead",
      );
      expect(w.records.get(ID)?.phase).toBe("running");
      // Its merge taken, the run goes on: the layer above may merge it in too.
      const d = w.runner.delivery(asMerge(1), out(C1), null, null);
      expect(yield* w.take(d)).toBe("acked");
      expect(w.runner.request(rid(2))).toMatchObject({ trunkSha: C1, update: "either" });
      yield* w.deliver(2, out(C2));
      yield* w.deliver(3, out(C3));
      expect(w.ended.map(([, o]) => o.kind === "created" && o.progress.merged)).toEqual([[0]]);
    }),
  );

  it.effect(
    "a merge that runs out of time too is not asked again: the queue runs the job again",
    () =>
      Effect.gen(function* () {
        const w = world();
        yield* w.run.begin(stack());
        yield* w.deliver(1, TIMED_OUT);
        yield* w.take(w.runner.delivery(asMerge(1), TIMED_OUT, null, null));
        expect(w.starts()).toEqual([`start ${rid(1)}`, `start ${asMerge(1)}`]);
        expect(w.finished).toEqual([
          [
            ID,
            {
              kind: "error",
              reason: "the job ran out of time",
              agentUnavailable: null,
              heads: [H1, H2, H3],
            },
          ],
        ]);
        expect(w.restacks()).toEqual([]);
      }),
  );

  it.effect("a layer that may not merge, over a replayed one, is not asked again as a merge", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, out(C1));
      expect(w.runner.request(rid(2))).toMatchObject({ update: "rebase" });
      yield* w.deliver(2, TIMED_OUT);
      expect(w.starts()).toEqual([`start ${rid(1)}`, `start ${rid(2)}`]);
      expect(w.finished).toEqual([
        [
          ID,
          {
            kind: "error",
            reason: "the job ran out of time",
            agentUnavailable: null,
            heads: [H1, H2, H3],
          },
        ],
      ]);
    }),
  );

  it.effect(
    "a layer above the bottom is asked again as a merge with its pinned plan, told on its PR",
    () =>
      Effect.gen(function* () {
        const w = world({ upToDate: [`${TRUNK_SHA}..${H1}`] });
        // An agent on a ChatGPT login: only OpenAI's can be.
        const job = { ...stack(), settings: settings({ provider: "openai", model: "gpt-x" }) };
        w.jobs.set(ID, { spec: job, open: true, startedAt: 0, deadline: Number.MAX_SAFE_INTEGER });
        w.onPlan(true);
        yield* w.run.begin(job);
        // The credential changes after the layer was asked: the retry asks as the layer was.
        w.onPlan(false);
        expect(yield* w.deliver(2, TIMED_OUT)).toBe("acked");
        expect(w.runner.request(asMerge(2))).toMatchObject({ update: "merge" });
        expect(w.runner.request(asMerge(2))?.settings.onPlan).toBe(true);
        expect(w.records.get(ID)?.phase).toBe("running");
        expect(w.told).toContain(
          "#2 merging-base: the job ran out of time: merging `main` in instead",
        );
      }),
  );

  it.effect("a timed-out delivery told twice asks the merge once", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      const d = w.runner.delivery(rid(1), TIMED_OUT, null, null);
      yield* w.take(d);
      // Not the attempt the run awaits now: acked, nothing asked again.
      expect(yield* w.take(d)).toBe("acked");
      expect(w.starts()).toEqual([`start ${rid(1)}`, `start ${asMerge(1)}`]);
      expect(w.recorded.filter((k) => k.endsWith(":again"))).toEqual([`${rid(1)}:again`]);
    }),
  );
});

// The Rust ran a stack's layers in one call, with no deadline over the whole: each layer's agent
// had its own. Here each layer is its own runner job: the queue's deadline is pushed out by the
// runner's whole allowance as each layer is asked, so it always covers the layer in flight.
describe("the time the queue gives a stack's run", () => {
  const extensions = (w: ReturnType<typeof world>) =>
    w.log.filter((l) => l.startsWith("extended")).length;

  // The first layer never taken: each poll's start fails, and no deadline moves, so the queue's
  // own deadline for the job is reached.
  it.effect("is not asked for a first layer the runner has not taken", () =>
    Effect.gen(function* () {
      const w = world();
      w.runner.startsIn = "Accepting";
      for (let poll = 0; poll < 5; poll++) {
        const exit = yield* Effect.exit(w.run.begin(stack()));
        expect(exit._tag).toBe("Failure");
      }
      expect([extensions(w), w.records.get(ID)?.inFlight?.asked]).toEqual([0, false]);
    }),
  );

  // A later layer refused for now on every try: each sweep's ask fails, and no deadline moves,
  // so the queue's deadline set when the layer below was taken is reached.
  it.effect("is not asked for a later layer whose ask keeps failing", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      expect(extensions(w)).toBe(1);
      w.runner.refusing = "AtCapacity";
      yield* Effect.exit(w.deliver(1, out(C1)));
      for (let sweep = 0; sweep < 5; sweep++) yield* Effect.exit(w.run.sweep(ID));
      expect([extensions(w), w.records.get(ID)?.inFlight?.layer]).toEqual([1, 2]);
    }),
  );

  it.effect("a layer's request the runner refuses for good ends the run, not asked for ever", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      w.invalid.add(rid(2));
      yield* w.deliver(1, out(C1));
      expect(w.finished).toEqual([
        [
          ID,
          {
            kind: "error",
            reason: "#2: the job runner refused the request: settings",
            agentUnavailable: null,
            heads: [H1, H2, H3],
          },
        ],
      ]);
      expect([w.records.get(ID)?.phase, w.restacks(), extensions(w)]).toEqual(["done", [], 1]);
    }),
  );

  it.effect("is the runner's allowance from each layer's asking, a merge's retry too", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.run.begin(stack());
      yield* w.deliver(1, TIMED_OUT);
      yield* w.take(w.runner.delivery(asMerge(1), out(C1), null, null));
      yield* w.deliver(2, out(C2));
      const asks = w.log.filter((l) => l.startsWith("extended") || l.startsWith("start"));
      // Each once the runner has taken the layer, never before.
      expect(asks).toEqual([
        `start ${rid(1)}`,
        `extended ${ID} ${JOB_WAIT_MS}`,
        `start ${asMerge(1)}`,
        `extended ${ID} ${JOB_WAIT_MS}`,
        `start ${rid(2)}`,
        `extended ${ID} ${JOB_WAIT_MS}`,
        `start ${rid(3)}`,
        `extended ${ID} ${JOB_WAIT_MS}`,
      ]);
    }),
  );

  it.effect("is not asked for a layer kept with no job", () =>
    Effect.gen(function* () {
      const w = world({ upToDate: [`${TRUNK_SHA}..${H1}`] });
      yield* w.run.begin(stack());
      expect(w.log.filter((l) => l.startsWith("extended"))).toEqual([
        `extended ${ID} ${JOB_WAIT_MS}`,
      ]);
      expect(w.starts()).toEqual([`start ${rid(2)}`]);
    }),
  );
});
