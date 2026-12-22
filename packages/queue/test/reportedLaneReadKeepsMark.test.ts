import { expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("syncWhileRunningLaggingSnapshotDoesNotDiscardEndingMark", () => {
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
  let snapBeforeWrite: ReturnType<Fake["state"]["pr"]> | undefined;
  run.at(35_000, (s) => {
    s.behind.push("pr-2-v0");
    failPullHead = true;
  });
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (failPullHead && name === "addLabel" && args[1] === 2 && args[2] === FAILED) {
        const pr = run.gh.state.pr(2);
        snapBeforeWrite = { ...pr, labels: [...pr.labels], labelEvents: [...pr.labelEvents] };
      }
      if (failPullHead && name === "pullHead" && args[1] === 3) {
        failPullHead = false;
        if (snapBeforeWrite !== undefined) {
          run.gh.state.frozen.set(2 as never, [snapBeforeWrite, 1, "both"]);
        }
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
      const exits2 = (yield* run.exits()).filter(([n]) => n === 2);
      expect(exits2.map(([, o]) => o)).toEqual(["ejected"]);
      expect(run.commentsOn(2).filter((c) => c.startsWith("Left the queue"))).toEqual([]);
    }),
    run.layer,
  );
});
