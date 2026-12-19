// "Rebasing onto" is said once a rebase: a start that found the branch pushed to begins it again
// with nothing new to say, but a push once the rebase is over begins a new one, which says so.
import { expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("a push once a rebase is over begins a new one, said again", () => {
  const run = Run.onTheLane(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
      s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
    }),
  );
  let pushed = false;
  // The author pushes as the lane waits for the rebased head's checks.
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (!pushed && name === "checks" && run.rebase.rebases === 1) {
        pushed = true;
        run.gh.state.push(1 as never, "pr-1-v1");
        run.gh.state.behind.push("pr-1-v1");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tick();
      expect(pushed).toBe(true);
      expect(run.rebase.rebases).toBe(2);
      expect(run.commentsOn(1).filter((c) => c.startsWith("Rebasing onto"))).toHaveLength(2);
    }),
    run.layer,
  );
});

// The job a rebase adds is new, read off the branches first: a delivery that commits while the
// branch is read (a result or more time for every job under the trunk) changes nothing of the run.
it.effect("a rebase decides as it would whatever deliveries commit as it reads the branch", () =>
  Effect.gen(function* () {
    const outcome = (deliver: boolean) => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.strict = true;
          s.behind.push("pr-1-v0");
        }),
      );
      let delivered = 0;
      return Effect.provide(
        Effect.gen(function* () {
          const queue = yield* Queue;
          const q = yield* QueueStore;
          if (deliver)
            run.onCall = (_, name) =>
              Effect.gen(function* () {
                if (name !== "branchSha") return;
                const now = yield* Clock.currentTimeMillis;
                for (const job of yield* q.jobsUnder("main")) {
                  yield* queue.jobFinished(job.id, {
                    kind: "error",
                    reason: "a late delivery",
                    agentUnavailable: null,
                  });
                  yield* queue.jobExtended(job.id, now + 3_600_000);
                  delivered += 1;
                }
              });
          yield* run.drain();
          return {
            kinds: yield* run.kinds(1 as never),
            merged: run.merged(),
            said: run.commentsOn(1).filter((c) => c.startsWith("Rebasing onto")).length,
            delivered,
          };
        }),
        run.layer,
      );
    };
    const quiet = yield* outcome(false);
    const busy = yield* outcome(true);
    expect(quiet.kinds).toContain("rebasing");
    expect({ ...busy, delivered: 0 }).toEqual({ ...quiet, delivered: 0 });
    expect(busy.delivered).toBeGreaterThan(0);
  }),
);
