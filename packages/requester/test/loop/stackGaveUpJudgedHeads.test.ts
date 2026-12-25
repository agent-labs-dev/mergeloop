// A stack's fix beside the lane reads its branches when its run starts, after the queue saved its
// job: a layer above the fixed one pushed to then, the fix still runs, and gives up on the heads its
// run read, not the job's, which the lane and getting ready keep.
import { afterAll, beforeAll, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, Run } from "../../../queue/test/support/Run.ts";
import { QueueStore, RepoStore } from "../../../store/src/index.ts";
import { scriptedJobs } from "./scriptedRunner.ts";

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

it.effect(
  "keeps a stack's give-up beside the lane on the heads its run read, after a push at its start",
  () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10 as PrNumber, [1, 2] as Array<PrNumber>, [1, 2] as Array<PrNumber>);
        s.required = ["ci"];
        s.checksOn.set(s.head(1 as PrNumber), new Map([["ci", "Failed"]]));
      }),
    ).jobsBesideTheLane(true);
    run.rebase.fixGivesUp = "the agent gave up: a flaky test";
    let pushed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        // After the queue saved the bottom's fix's job, before the stack's run reads the branches:
        // the layer above moves, which the fix does not judge.
        if (!pushed && name === "sandbox.start") {
          pushed = true;
          run.gh.state.push(2 as PrNumber, "pr-2-pushed");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        // The fix's job, then its give-up taken: the lane takes the stack on from there.
        yield* run.tick();
        yield* run.tick();
        expect(pushed).toBe(true);
        expect(run.rebase.started).toHaveLength(1);
        const lanes = yield* (yield* RepoStore).lanes;
        const lane = lanes.find((l) => l.trunk === "main")?.lane ?? Lane.emptyLane;
        const gave = Lane.gaveUp(lane, 10 as PrNumber);
        const marks = yield* Effect.flatMap(QueueStore, (q) => q.prepMarks);
        expect({
          gaveUp: Option.map(gave, (g) => [g.layer, g.heads.at(-1)]),
          left: marks.find((m) => m.pr === 10 && m.kind === "left")?.head,
        }).toEqual({ gaveUp: Option.some([0, "pr-2-pushed"]), left: "pr-2-pushed" });
      }),
      run.layer,
    );
  },
);
