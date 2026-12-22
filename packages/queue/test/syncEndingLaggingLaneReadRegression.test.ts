import { expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

// The tick writes the fork's ejection labels, then fails before committing its records.
// The running job's next sync sees a snapshot from before those writes. It must keep
// the ending for a later read, since its sync cannot repeat the label writes.
it.effect("aLaggingLaneReadPreservesACompletedEnding", () => {
  const run = Run.onTheLane(
    new Fake((s) => {
      s.required = ["ci"];
      s.addPr(1);
      s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
      s.addForkPr(2);
      s.pr(2).headRepository = Option.some({
        nameWithOwner: "org/r",
        owner: { kind: "Organization" },
      });
      s.checksOn.set("pr-2-v0", new Map([["ci", "Pending"]]));
      s.addForkPr(3);
    }),
  );
  run.config = { ...run.config, webhooks: true };
  run.withForksLabeled();
  let failPullHead = false;
  let frozen = false;
  run.at(35_000, (s) => {
    s.behind.push("pr-2-v0");
    failPullHead = true;
  });
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (!frozen && name === "addLabel" && args[1] === 2 && args[2] === FAILED) {
        frozen = true;
        run.gh.state.freeze(2, 1);
      }
      if (failPullHead && name === "pullHead" && args[1] === 3) {
        failPullHead = false;
        run.gh.state.failNext.push("pullHead");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* Effect.flatMap(Queue, (q) => q.wake);
      yield* run.alarms(
        Effect.map(Clock.currentTimeMillis, (t) => t >= 35_000),
        1_000,
      );
      yield* Effect.flatMap(Queue, (q) => q.wake);
      yield* run.alarms(
        Effect.map(Clock.currentTimeMillis, (t) => t >= 180_000),
        1_000,
      );
      expect(frozen).toBe(true);
      expect(run.labels(2)).toEqual([FAILED]);
      const exits2 = (yield* run.exits()).filter(([n]) => n === 2);
      expect(exits2.map(([, o]) => o)).toEqual(["ejected"]);
      expect(run.commentsOn(2).filter((c) => c.startsWith("Left the queue"))).toEqual([]);
    }),
    run.layer,
  );
});
