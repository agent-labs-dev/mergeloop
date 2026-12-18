// A stack's rebase reads its branches when it starts, after the queue saved its job.
import { afterAll, beforeAll, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, Run } from "../../../queue/test/support/Run.ts";
import { QueueStore } from "../../../store/src/index.ts";
import { scriptedJobs } from "./scriptedRunner.ts";

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

it.effect("keeps a stack's conflict against the head its rebase actually judged", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10 as PrNumber, [1, 2] as Array<PrNumber>, [1, 2] as Array<PrNumber>);
      s.required = ["ci"];
      s.behind = [s.head(1 as PrNumber), s.head(2 as PrNumber)];
    }),
  );
  run.rebase.conflictsOn = [10];
  let pushed = false;
  run.onCall = (_, name) =>
    Effect.sync(() => {
      // After the queue screened the old heads, before the stack run reads the branches.
      if (!pushed && name === "sandbox.start") {
        pushed = true;
        run.gh.state.push(2 as PrNumber, "pr-2-pushed");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tick();
      expect(pushed).toBe(true);
      expect(yield* run.lane()).toEqual([[10, "Held(PrepRebasing)"]]);
      const marks = yield* Effect.flatMap(QueueStore, (q) => q.prepMarks);
      yield* run.tick();
      expect({
        head: marks.find((m) => m.pr === 10 && m.kind === "conflict")?.head,
        asked: yield* run.prepAsked(),
        rebases: run.rebase.rebases,
      }).toEqual({
        head: "pr-2-pushed",
        asked: [[10, { kind: "rebase" }]],
        rebases: 1,
      });
    }),
    run.layer,
  );
});

// One PR's rebase reads its branch before it asks the runner: pushed to since the job was saved, it
// answers that the head moved, and no conflict is marked on the head it was asked for.
it.effect("keeps no conflict of one PR's on a head its rebase was asked for and never read", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1 as PrNumber);
      s.required = ["ci"];
      s.strict = true;
      s.behind = [s.head(1 as PrNumber), "pr-1-pushed"];
    }),
  );
  run.rebase.conflictsOn = [1];
  let pushed = false;
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (!pushed && name === "sandbox.start") {
        pushed = true;
        run.gh.state.push(1 as PrNumber, "pr-1-pushed");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tick();
      expect(pushed).toBe(true);
      const marks = yield* Effect.flatMap(QueueStore, (q) => q.prepMarks);
      const conflicts = marks.filter((m) => m.pr === 1 && m.kind === "conflict");
      // The first start answered that the head moved; the rebase of the pushed head conflicted.
      expect(conflicts.map((m) => m.head)).toEqual(["pr-1-pushed"]);
      expect(yield* run.kinds(1)).toContain("rebasing");
    }),
    run.layer,
  );
});
