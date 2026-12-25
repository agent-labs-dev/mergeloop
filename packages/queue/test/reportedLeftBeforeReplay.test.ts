import { expect, it } from "@effect/vitest";
import { RepoConfig } from "@mergeloop/core";
import { defaultSettings } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const PRIORITY = RepoConfig.labels(defaultSettings()).priority;

it.effect("refusedDropMergedOutsideBeforeReplayStillPostsMergedOutsideComment", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addForkPr(1);
      s.pr(1).isDraft = true;
      s.pr(1).labels = [TRIGGER, PRIORITY];
    }),
  );
  run.config = { ...run.config, webhooks: true };
  run.withForksLabeled();
  let failPriority = false;
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (failPriority && name === "removeLabel" && args[1] === 1 && args[2] === PRIORITY) {
        failPriority = false;
        run.gh.state.failNext.push("removeLabel");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.push(1, "pr-1-v1");
      failPriority = true;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      run.gh.state.pr(1).state = "MERGED";
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect((yield* run.exits()).filter(([n]) => n === 1).map(([, o]) => o)).toEqual([
        "merged-outside",
      ]);
      expect(run.commentsOn(1).some((c) => c.startsWith("Merged outside MergeLoop"))).toBe(true);
    }),
    run.layer,
  );
});
