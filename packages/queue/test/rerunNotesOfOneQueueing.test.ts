// A note of what ran again is of one queueing, on one trunk: a PR queued again, or onto another
// trunk, merges with none of the notes it earned before. What GitHub refused to run again stays,
// being of a head, whichever trunk the PR is queued onto.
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
    "a layer taken off a stack on release and onto main merges with no note from release",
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
          // Main takes PR 1 at once, as the Rust's `units_into` does, which asks only whether
          // another lane holds PR 1 itself, not the stack it was a layer of: main's lane, ticked
          // first, merges it while release's still holds the stack, which then merges PR 2 alone.
          expect(run.merged()).toEqual([1, 2]);
          expect(run.gh.state.reran).toEqual(["pr-1-r1"]);
          const merged = run.commentsOn(1).find((c) => c.startsWith("Merged as ")) ?? "";
          expect(merged).not.toContain("likely flaky");
        }),
        run.layer,
      );
    },
  );
});
