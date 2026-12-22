// A run whose enqueue another step ended between the step that saved its merge intent and the step
// that would ask for it: it retires there, and no merge is asked. Once it has asked, it sees the
// merge through, as main's run does (`runOfAnEndedEnqueue`, merge pending).
import { expect, it } from "@effect/vitest";
import { Job, Lane, type PrNumber, RepoConfig } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { make as endedEnqueue } from "./support/endedEnqueue.ts";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

it.effect("aRunWhoseEnqueueEndedBeforeItsMergeIsAskedRetiresWithoutAsking", () => {
  const run = Run.new(new Fake((s) => s.addPr(1)));
  const n = 1 as PrNumber;
  return Effect.provide(
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const q = yield* QueueStore;
      const [synced] = Lane.sync(Lane.emptyLane, [
        {
          number: n,
          priority: false,
          hold: Option.none(),
          summary: Lane.emptyPrSummary,
          layers: [],
          pin: Option.none(),
          labeled: [],
        },
      ]);
      yield* seed(
        store.transaction(
          Effect.gen(function* () {
            yield* store.record(n, "enqueued", "added to the queue", 0);
            yield* store.saveLane("main", {
              ...Lane.activate(synced, n),
              merging: Option.some({ number: n, prs: [n], top: n, head: "pr-1-r1" }),
            });
          }),
        ),
      );
      const seq = Option.getOrThrow(yield* store.enqueueSeq(n));
      yield* seed(
        q.saveRun("main", {
          kind: "job",
          id: "main/1/1",
          unit: {
            number: 1,
            base: "main",
            stacked: false,
            layers: [{ number: 1, headRefName: "pr-1", head: "pr-1-v0", isCrossRepository: false }],
          },
          enqueues: [[1, seq]],
          settings: Schema.encodeSync(RepoConfig.RepoSettings)(run.settings),
          snap: {
            trunkSha: "trunk-0",
            defaultBranch: "main",
            mergeMethod: "merge",
            mergeMethods: ["squash", "rebase", "merge"],
          },
          job: Schema.encodeSync(Job.Job)(Job.start(1, 0)),
          heads: ["pr-1-r1"],
          failing: 0,
          unreported: [],
          publishedAt: 0,
          maySkipRebase: true,
          asIs: false,
          agent: true,
          jobs: 1,
          fixesCounted: true,
          syncedAt: 0,
          waiting: { kind: "mergeAsk" },
        }),
      );
      // Another step ended the enqueue: its exit is on record, and its labels on the PR.
      run.gh.state.pr(1).labels = [FAILED];
      yield* seed(
        store.recordExit("main", n, "ejected", "", Option.none(), Lane.emptyPrSummary, 1),
      );
      yield* seed(q.arm("lane:main", 1));
      yield* run.drain();
      expect(run.gh.state.mergeAsks).toBe(0);
      expect(run.merged()).toEqual([]);
      expect(yield* q.runs).toEqual([]);
      expect((yield* run.exits()).map(([m, k]) => [m, k])).toEqual([[1, "ejected"]]);
      expect(run.commentsOn(1)).toEqual([]);
    }),
    run.layer,
  );
});

for (const ending of ["forkStackHere"] as const)
  it.effect(`aRunWhoseMergeIsPendingSeesItThroughAsMain:${ending}`, () => {
    // Its merge asked, GitHub has it pending as the sync ejects the PR: the run polls on, the
    // merge lands, and it says so, as main's does. The ejection stays the enqueue's one exit.
    const { run } = endedEnqueue(ending, "mergeStatus", false);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        expect(run.merged()).toEqual([1]);
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "ejected"]);
        expect((yield* run.exits()).filter(([m]) => m === 1).map(([, k]) => k)).toEqual([
          "ejected",
        ]);
        expect(run.commentsOn(1).slice(-2)).toEqual([
          expect.stringMatching(/^Stacks with a PR from a fork/),
          "Merged as merge-1.",
        ]);
        expect(run.gh.state.pr(1).labels).toEqual([]);
      }),
      run.layer,
    );
  });

// The fork stack on the other trunk waits for main to let PR 1 go, as a PR is in one lane at a
// time: main's merge lands, and nothing of release's reaches PR 1. Before, release took the stack at
// once, as the Rust's `units_into` would, and ejected it as the merge landed.
it.effect("aRunWhoseMergeIsPendingSeesItThroughAsMain:forkStackThere", () => {
  const { run } = endedEnqueue("forkStackThere", "mergeStatus", false);
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.webhook();
      yield* run.quiet();
      expect(run.merged()).toEqual([1]);
      expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
      expect((yield* run.exits()).filter(([m]) => m === 1).map(([, k]) => k)).toEqual(["merged"]);
      expect(run.commentsOn(1).at(-1)).toBe("Merged as merge-1.");
      expect(run.commentsOn(1).some((c) => c.startsWith("Stacks with a PR from a fork"))).toBe(
        false,
      );
    }),
    run.layer,
  );
});
