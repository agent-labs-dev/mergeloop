// A PR is in one lane at a time: a lane takes no unit with a PR another lane holds, as an entry or
// a layer of one, until that lane lets it go. The Rust's `units_into` asked only of the PR itself,
// as its lanes ran one job at a time; this differs on purpose. And a note of what ran again is of
// one queueing: a PR queued again, or onto another trunk, merges with none of the notes it earned
// before. What GitHub refused to run again stays, being of a head, whichever trunk it is queued on.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a rerun's notes are of one queueing", () => {
  it.effect(
    "a layer taken off a stack on release waits for release to let it go, then merges on main with no note from release, differing from the Rust on purpose",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.config = Option.some("version: 1\nbranches: [release]\n");
          s.addBranch("release");
          s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
          s.pr(1).baseRefName = "release";
          s.pr(1).stack = Option.some({ number: pr(10), baseRefName: "release" });
          s.pr(2).stack = Option.some({ number: pr(10), baseRefName: "release" });
          s.required = ["ci"];
          s.actions = true;
          s.flaky = true;
          s.checks.set("ci", "Passed");
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        }),
      );
      return Effect.provide(
        Effect.gen(function* () {
          // Release's lane holds the stack at its merge, PR 1's flaky job noted.
          run.gh.state.mergePending = 10;
          yield* run.webhook();
          yield* run.alarms(
            Effect.map(run.flakes(), (fs) => fs.some((f) => f.pr === 1 && f.kind === "passed")),
          );
          // PR 1 leaves the stack for main, and release's merge goes on.
          run.gh.state.pr(1).stack = Option.none();
          run.gh.state.pr(1).baseRefName = "main";
          run.gh.state.stacks.set(pr(10), [pr(2)]);
          run.gh.state.mergePending = 0;
          yield* TestClock.adjust(Duration.seconds(15));
          yield* run.tick();
          // Release still holds the stack, PR 1 a layer of it: main takes nothing, release merges
          // PR 2 and lets PR 1 go.
          expect(run.merged()).toEqual([2]);
          expect((yield* run.kinds(pr(1))).filter((k) => k === "enqueued")).toHaveLength(1);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          expect(run.merged()).toEqual([2, 1]);
          expect(run.commentsOn(1).filter((c) => c.startsWith("Merged as "))).toEqual([
            "Merged as merge-1.",
          ]);
          expect(run.gh.state.reran).toEqual(["pr-1-r1"]);
          const merged = run.commentsOn(1).find((c) => c.startsWith("Merged as ")) ?? "";
          expect(merged).not.toContain("likely flaky");
        }),
        run.layer,
      );
    },
  );
});
