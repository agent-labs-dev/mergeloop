// A start whose answer was uncertain can report while its retry is in flight. The
// committed result wins even when that retry fails.
import { beforeEach, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { GettingReady, Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { jobsThrough, Run } from "./support/Run.ts";

beforeEach((ctx) => {
  if (jobsThrough.current !== undefined)
    ctx.skip("uses the script's not-yet answer and transient start failure");
});

it.effect("keeps a reported give-up when an outstanding start retry fails", () => {
  const number = 1 as PrNumber;
  const run = Run.new(
    new Fake((s) => {
      s.addPr(number);
      s.required = ["ci"];
      s.checksOn.set(s.head(number), new Map([["ci", "Failed"]]));
    }),
  ).jobsBesideTheLane(true);
  run.rebase.notYet = 1;
  return Effect.provide(
    Effect.gen(function* () {
      const queue = yield* Queue;
      const q = yield* QueueStore;
      yield* run.tick();
      const [job] = yield* q.jobsUnder(GettingReady.PREP_KEY);
      expect(job?.started).toBe(false);
      const head = run.gh.state.head(number);
      let reported = false;
      run.rebase.refuse = "transient";
      run.onCall = (_, name) =>
        Effect.gen(function* () {
          if (name !== "sandbox.start" || reported || job === undefined) return;
          reported = true;
          // The runner's result commits after beside read the unfinished row,
          // before the outstanding retry returns its start error.
          yield* queue.jobFinished(job.id, {
            kind: "event",
            event: { kind: "FixGaveUp", reason: "a flaky test", heads: [head] },
          });
        });
      yield* run.tick();
      expect(reported).toBe(true);
      const lane = yield* (yield* RepoStore).loadLane("main");
      expect(Lane.gaveUp(lane, number)).toEqual(
        Option.some({ heads: [head], layer: 0, failed: ["ci"] }),
      );
      expect(yield* run.messages(number, "prep-left")).toEqual(["a flaky test"]);
    }),
    run.layer,
  );
});
