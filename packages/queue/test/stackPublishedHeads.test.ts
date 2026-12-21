// A stack's tested heads are the heads the queue published: its publish names every layer's, and
// the branches, read once after it, are the check. A layer whose branch is not at its published
// head was pushed to, and the stack starts over, as on a push anywhere. GitHub merges a stack only
// when its history is linear (`linearStacks`).
import { describe, expect, it } from "@effect/vitest";
import type { JobResult, SandboxJob } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { startsOf } from "./support/pushed.ts";
import { Run, seed } from "./support/Run.ts";

/** A stack of `layers`, every one queued, on a repo whose stacks merge only when linear. */
const stackOf = (layers: ReadonlyArray<number>, more: (s: State) => void = () => {}) =>
  Run.new(
    new Fake((s) => {
      s.required = ["ci"];
      s.linearStacks = true;
      s.addStack(10 as never, layers as never, layers as never);
      more(s);
    }),
  );

/**
 * Layer `n`'s branch set to `to` just before the queue reads it, once its head is `published`: a
 * push in the moment after the queue's publish, before its read of the branches.
 */
const pushAsRead = (run: Run, n: number, published: string, to: string) => {
  let pushed = false;
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (pushed || name !== "branchSha" || args[1] !== `pr-${n}`) return;
      if (run.gh.state.head(n as never) !== published) return;
      pushed = true;
      run.gh.state.push(n as never, to);
    });
  return () => pushed;
};

const settle = (run: Run) =>
  Effect.gen(function* () {
    yield* run.tick();
    yield* run.drain();
  });

describe("a stack's tested heads are the ones the queue published", () => {
  it.effect(
    "a lower layer pushed after the publish, before the queue reads it, starts the stack over, differing from the Rust on purpose",
    () => {
      // The Rust took the branches as read for the heads it tested, and the merge GitHub refused
      // ejected the stack.
      const run = stackOf([1, 2]);
      const pushed = pushAsRead(run, 1, "pr-1-r1", "pr-1-x");
      const starts = startsOf(run);
      return Effect.provide(
        Effect.gen(function* () {
          yield* settle(run);
          expect(pushed()).toBe(true);
          // Started over at once, as on a push anywhere: no wait for a poll.
          const [first, second] = [...starts.values()];
          expect(second).toBe(first);
          expect(yield* run.kinds(1)).toEqual([
            "enqueued",
            "rebasing",
            "published",
            "head-moved",
            "rebasing",
            "published",
            "merged",
          ]);
          expect(yield* run.kinds(2)).toContain("head-moved");
          expect(yield* run.messages(1, "head-moved")).toEqual(["the PR branch was pushed to"]);
          expect(run.rebase.publishedFrom.get("pr-1-r2")).toBe("pr-1-x");
          expect(run.gh.state.mergedHeads).toEqual([[2, "pr-2-r2"]]);
          expect(run.merged()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );

  for (const [n, name] of [
    [1, "the lowest"],
    [2, "the middle"],
    [3, "the top"],
  ] as const) {
    it.effect(`of three, ${name} layer pushed after the publish starts the stack over`, () => {
      const run = stackOf([1, 2, 3]);
      const pushed = pushAsRead(run, n, `pr-${n}-r1`, `pr-${n}-x`);
      return Effect.provide(
        Effect.gen(function* () {
          yield* settle(run);
          expect(pushed()).toBe(true);
          for (const pr of [1, 2, 3]) expect(yield* run.kinds(pr)).toContain("head-moved");
          expect(run.rebase.rebases).toBe(2);
          expect(run.rebase.publishedFrom.get(`pr-${n}-r2`)).toBe(`pr-${n}-x`);
          expect(run.gh.state.mergedHeads).toEqual([[3, "pr-3-r2"]]);
          expect(run.merged()).toEqual([1, 2, 3]);
        }),
        run.layer,
      );
    });
  }

  it.effect(
    "a lower layer set back to a commit the layer above holds is a push: the stack starts over",
    () => {
      const run = stackOf([1, 2], (s) => s.parents.set("pr-1-r1", "pr-1-before"));
      const pushed = pushAsRead(run, 1, "pr-1-r1", "pr-1-before");
      return Effect.provide(
        Effect.gen(function* () {
          yield* settle(run);
          expect(pushed()).toBe(true);
          expect(yield* run.kinds(1)).toContain("head-moved");
          expect(run.rebase.publishedFrom.get("pr-1-r2")).toBe("pr-1-before");
          expect(run.gh.state.head(1 as never)).toBe("pr-1-r2");
          expect(run.merged()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );

  it.effect("a lower layer pushed after a fix's publish starts the stack over", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addStack(10 as never, [1, 2] as never, [2] as never);
        s.required = ["ci"];
        s.linearStacks = true;
        s.checks.set("ci", "Passed");
        s.checksOn.set("pr-2-r1", new Map([["ci", "Failed"]]));
      }),
    );
    run.rebase.custom = (job: SandboxJob) => {
      if (job.task === "fix") return { result: run.rebase.fix(job, job.layer, job.head) };
      if (job.task === "recheck") return { result: run.rebase.recheck(job, job.layer, job.head) };
      return { result: run.rebase.rebase(job, job.conflicts) };
    };
    // Once the fix is published on layer 2, layer 1 is pushed as the queue reads it.
    const pushed = pushAsRead(run, 1, "pr-1-r1", "pr-1-x");
    const onCall = run.onCall;
    run.onCall = (n, name, args) =>
      run.rebase.fixes.length === 0 ? Effect.void : (onCall?.(n, name, args) ?? Effect.void);
    return Effect.provide(
      Effect.gen(function* () {
        yield* settle(run);
        expect(pushed()).toBe(true);
        expect(run.rebase.fixes).toHaveLength(1);
        // The fix's publish is recorded, then the push found after it.
        const kinds = yield* run.kinds(1);
        const moved = kinds.indexOf("head-moved");
        expect(kinds.slice(moved - 1, moved + 1)).toEqual(["published", "head-moved"]);
        expect(yield* run.messages(1, "published")).toContain("pr-2-r1-f1");
        expect(yield* run.kinds(2)).not.toContain("ejected");
        expect(run.rebase.publishedFrom.get("pr-1-r2")).toBe("pr-1-x");
        expect(run.merged()).toEqual([1, 2]);
      }),
      run.layer,
    );
  });

  it.effect("pushed after each of two publishes in a row, it starts over each time", () => {
    const run = stackOf([1, 2]);
    const first = pushAsRead(run, 1, "pr-1-r1", "pr-1-x");
    let second = false;
    const onFirst = run.onCall;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        onFirst?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          if (second || name !== "branchSha" || args[1] !== "pr-1") return;
          if (run.gh.state.head(1 as never) !== "pr-1-r2") return;
          second = true;
          run.gh.state.push(1 as never, "pr-1-y");
        }),
      );
    return Effect.provide(
      Effect.gen(function* () {
        yield* settle(run);
        expect([first(), second]).toEqual([true, true]);
        expect((yield* run.kinds(1)).filter((k) => k === "head-moved")).toHaveLength(2);
        expect(run.rebase.publishedFrom.get("pr-1-r3")).toBe("pr-1-y");
        expect(run.merged()).toEqual([1, 2]);
      }),
      run.layer,
    );
  });

  it.effect(
    "a single PR's publish is taken as its branch shows it, whatever heads it names",
    () => {
      const run = Run.new(new Fake((s) => s.addPr(1 as never)));
      // Only a stack's publish names its layers' heads: one PR's that did is not held to them.
      run.rebase.custom = (job: SandboxJob) => {
        const result: JobResult = run.rebase.rebase(job, "resolve");
        if (result.kind !== "event" || result.event.kind !== "Rebased") return { result };
        return { result: { kind: "event", event: { ...result.event, heads: ["elsewhere"] } } };
      };
      return Effect.provide(
        Effect.gen(function* () {
          const calls: Array<string> = [];
          run.onCall = (_, name) => Effect.sync(() => void calls.push(name));
          yield* settle(run);
          expect(yield* run.kinds(1)).not.toContain("head-moved");
          expect(run.rebase.rebases).toBe(1);
          expect(run.merged()).toEqual([1]);
          // Its merge is asked on the PR's last read, as before: no branch read before it.
          expect(calls[calls.indexOf("merge") - 1]).toBe("pullRequest");
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "a clean publish and merge: each branch read once after the publish, and once as the merge is asked",
    () => {
      const run = stackOf([1, 2]);
      const calls: Array<string> = [];
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          calls.push(typeof args[1] === "string" ? `${name} ${args[1]}` : name);
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* settle(run);
          expect(run.merged()).toEqual([1, 2]);
          expect(calls).toEqual(CLEAN_PUBLISH_CALLS);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "a result that names no heads, as one told before, is taken as the branches show it",
    () => {
      const run = stackOf([1, 2], (s) => {
        s.linearStacks = false;
      });
      // As a stack's result stored before its publish named every layer's head.
      run.rebase.custom = (job: SandboxJob) => {
        const result: JobResult = run.rebase.rebase(job, "resolve");
        if (result.kind !== "event" || result.event.kind !== "Rebased") return { result };
        const { heads: _, ...told } = result.event;
        return { result: { kind: "event", event: told } };
      };
      const pushed = pushAsRead(run, 1, "pr-1-r1", "pr-1-x");
      return Effect.provide(
        Effect.gen(function* () {
          yield* settle(run);
          expect(pushed()).toBe(true);
          // The branches as read are the heads tested, as before.
          expect(yield* run.kinds(1)).not.toContain("head-moved");
          expect(run.rebase.rebases).toBe(1);
          expect(run.merged()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );
  it.effect(
    "a lower layer pushed after a re-check's publish starts the stack over, the re-check not recorded",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [2] as never);
          s.required = ["ci"];
          s.linearStacks = true;
          s.checks.set("ci", "Passed");
          s.checksOn.set("pr-2-r1", new Map([["ci", "Failed"]]));
        }),
      );
      run.rebase.fixGivesUp = "the agent gave up: a flaky test";
      run.rebase.recheckPasses = true;
      // Once the re-check's commit is on layer 2, layer 1 is pushed as the queue reads it.
      const pushed = pushAsRead(run, 1, "pr-1-r1", "pr-1-x");
      const onCall = run.onCall;
      run.onCall = (n, name, args) =>
        run.gh.state.head(2 as never) !== "pr-2-r1-c"
          ? Effect.void
          : (onCall?.(n, name, args) ?? Effect.void);
      // The lane as the step that finds the push saves it.
      let found: { recheck: boolean; gaveUp: boolean } | undefined;
      run.repoStore = (store) => ({
        saveLane: (trunk, lane) => {
          const entry = lane.entries.find((e) => e.number === 10);
          if (pushed() && found === undefined && entry !== undefined) {
            found = { recheck: Option.isSome(entry.recheck), gaveUp: Option.isSome(entry.gaveUp) };
          }
          return store.saveLane(trunk, lane);
        },
      });
      return Effect.provide(
        Effect.gen(function* () {
          yield* settle(run);
          expect(pushed()).toBe(true);
          expect(yield* run.kinds(1)).toContain("rechecking");
          expect(yield* run.kinds(1)).toContain("head-moved");
          // The re-check overtaken: its head not kept to judge checks by, its give-up not spent.
          expect(found).toEqual({ recheck: false, gaveUp: true });
          expect(run.rebase.publishedFrom.get("pr-1-r2")).toBe("pr-1-x");
          expect(run.merged()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "a lower layer pushed after a fix's rebase onto the trunk starts the stack over",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [2] as never);
          s.required = ["ci"];
          s.linearStacks = true;
          s.checks.set("ci", "Passed");
          // Its rebase's checks fail on layer 1, and by its fix the trunk has moved on again.
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
          s.behind.push("pr-1-v0", "pr-1-r1");
        }),
      );
      // Once the fix's rebase is published, layer 1 is pushed as the queue reads it.
      const pushed = pushAsRead(run, 1, "pr-1-r2", "pr-1-x");
      return Effect.provide(
        Effect.gen(function* () {
          yield* settle(run);
          expect(pushed()).toBe(true);
          expect(run.rebase.fixes).toEqual([]);
          const kinds = yield* run.kinds(1);
          const moved = kinds.indexOf("head-moved");
          expect(kinds.slice(moved - 1, moved + 1)).toEqual(["published", "head-moved"]);
          expect(run.commentsOn(1).some((c) => c.includes("as the fix needs what"))).toBe(false);
          expect(run.rebase.publishedFrom.get("pr-1-r3")).toBe("pr-1-x");
          expect(run.merged()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );
});

describe("a stack's merge is asked while every layer is at its tested head", () => {
  it.effect(
    "a lower layer pushed as the merge is asked withholds it, and the stack starts over",
    () => {
      const run = stackOf([1, 2]);
      // Pushed as the screening reads the repo, just before its last read of the PRs, which lags
      // the push, as GitHub's PR read does for a few seconds: only the branch shows it.
      let pushed = false;
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (pushed || name !== "snapshot" || run.gh.state.head(1 as never) !== "pr-1-r1") return;
          pushed = true;
          run.gh.state.lagReads = 2;
          run.gh.state.push(1 as never, "pr-1-x");
          run.gh.state.lagReads = 0;
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* settle(run);
          expect(pushed).toBe(true);
          expect(yield* run.messages(1, "merge-withheld")).toEqual(["a layer's head moved"]);
          expect(yield* run.kinds(1)).toContain("head-moved");
          expect(run.rebase.publishedFrom.get("pr-1-r2")).toBe("pr-1-x");
          // Asked once, of the heads the second publish tested.
          expect(run.gh.state.mergedHeads).toEqual([[2, "pr-2-r2"]]);
          expect(run.merged()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "a resumed merge whose lower layer moved is not asked: the stack is taken up again, as when its top moved",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [2] as never);
          s.linearStacks = true;
        }),
      );
      return Effect.provide(
        Effect.gen(function* () {
          run.gh.state.mergeHangs = Option.some("pending");
          expect(yield* run.tick()).toBe("cut");
          const intent = yield* Effect.flatMap(RepoStore, (r) => r.loadLane("main"));
          expect(Option.map(intent.merging, (m) => m.heads)).toEqual(
            Option.some(["pr-1-r1", "pr-2-r1"]),
          );
          yield* seed(Effect.flatMap(QueueStore, (q) => q.deleteRun("main")));
          run.gh.state.push(1 as never, "pr-1-x");
          yield* TestClock.adjust(60_000);
          yield* settle(run);
          // The resumed ask withheld; the stack rebased again on the push, and merged.
          expect(run.gh.writes("merge")).toHaveLength(2);
          expect(run.rebase.rebases).toBe(2);
          expect(run.rebase.publishedFrom.get("pr-1-r2")).toBe("pr-1-x");
          expect(run.gh.state.mergedHeads).toEqual([[2, "pr-2-r2"]]);
          expect(run.merged()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );

  it.effect("of three, the middle layer pushed as the merge is asked withholds it", () => {
    const run = stackOf([1, 2, 3]);
    let pushed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (pushed || name !== "snapshot" || run.gh.state.head(2 as never) !== "pr-2-r1") return;
        pushed = true;
        run.gh.state.lagReads = 2;
        run.gh.state.push(2 as never, "pr-2-x");
        run.gh.state.lagReads = 0;
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* settle(run);
        expect(pushed).toBe(true);
        expect(yield* run.messages(2, "merge-withheld")).toEqual(["a layer's head moved"]);
        expect(run.rebase.publishedFrom.get("pr-2-r2")).toBe("pr-2-x");
        expect(run.gh.state.mergedHeads).toEqual([[3, "pr-3-r2"]]);
        expect(run.merged()).toEqual([1, 2, 3]);
      }),
      run.layer,
    );
  });

  it.effect("of three, a resumed merge whose middle layer moved is not asked", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10 as never, [1, 2, 3] as never, [3] as never);
        s.linearStacks = true;
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        run.gh.state.mergeHangs = Option.some("pending");
        expect(yield* run.tick()).toBe("cut");
        yield* seed(Effect.flatMap(QueueStore, (q) => q.deleteRun("main")));
        run.gh.state.push(2 as never, "pr-2-x");
        yield* TestClock.adjust(60_000);
        yield* settle(run);
        // The hung ask, and the one of the stack's second publish: none of the moved layer.
        expect(run.gh.writes("merge")).toHaveLength(2);
        expect(run.rebase.publishedFrom.get("pr-2-r2")).toBe("pr-2-x");
        expect(run.gh.state.mergedHeads).toEqual([[3, "pr-3-r2"]]);
        expect(run.merged()).toEqual([1, 2, 3]);
      }),
      run.layer,
    );
  });

  it.effect(
    "the intent keeps the heads the job tested, while the PRs' reads lag behind them: a clean merge goes on",
    () => {
      // GitHub's PR read shows the queue's publish only some reads later; its branches at once.
      const run = stackOf([1, 2], (s) => {
        s.lagReads = LAG_READS;
      });
      return Effect.provide(
        Effect.gen(function* () {
          yield* settle(run);
          const intent = run.gh.state.mergedHeads;
          expect(yield* run.kinds(1)).not.toContain("merge-withheld");
          expect(run.rebase.rebases).toBe(1);
          expect(intent).toEqual([[2, "pr-2-r1"]]);
          expect(run.merged()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );
});

/** How many reads of a PR show it as it was before a push. */
const LAG_READS = 6;

/**
 * A stack of two queued and merged with nothing pushed: every call, as the queue makes them. The
 * publish's calls are those it made before its result named every layer's head; the merge reads
 * each layer's branch once more, last before it is asked.
 */
const CLEAN_PUBLISH_CALLS: ReadonlyArray<string> = [
  "configFile",
  "snapshot",
  "createLabel",
  "createLabel",
  "createLabel",
  "stackLayers",
  "branchRules main",
  "checks pr-1-v0",
  "checks pr-2-v0",
  "branchRules main",
  "stickyComment",
  "stickyComment",
  "fixesUsed",
  "fixesUsed",
  "pullRequest",
  "pullRequest",
  "stackLayers",
  "branchSha pr-1",
  "branchSha pr-2",
  "stickyComment",
  "stickyComment",
  "pullRequest",
  "pullRequest",
  "stackLayers",
  "sandbox.start",
  "branchSha pr-1",
  "branchSha pr-2",
  "stickyComment",
  "stickyComment",
  "pullRequest",
  "pullRequest",
  "stackLayers",
  "branchSha main",
  "branchSha pr-1",
  "branchSha pr-2",
  "branchRules main",
  "checks pr-1-r1",
  "workflowsRunning pr-1-r1",
  "branchRules main",
  "checks pr-2-r1",
  "workflowsRunning pr-2-r1",
  "pullRequest",
  "pullRequest",
  "stackLayers",
  "branchSha pr-1",
  "branchSha pr-2",
  "commitMessages",
  "branchSha pr-1",
  "prBody",
  "commitMessages",
  "branchSha pr-2",
  "prBody",
  "pullRequest",
  "pullRequest",
  "mergedAs",
  "stackLayers",
  "branchSha pr-1",
  "branchSha pr-2",
  "branchRules main",
  "stackLayers",
  "pullRequest",
  "pullRequest",
  "branchSha pr-2",
  "snapshot",
  "pullRequest",
  "pullRequest",
  "branchSha pr-1",
  "branchSha pr-2",
  "merge",
  "mergeState",
  "removeLabel",
  "removeLabel",
  "removeLabel",
  "removeLabel",
  "removeLabel",
  "removeLabel",
  "stickyComment",
  "stickyComment",
  "configFile",
  "snapshot",
];
