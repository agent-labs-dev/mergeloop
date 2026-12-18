// Getting a PR ready off the lane, past what the Rust's own tests hold: how long it waits on a PR's
// checks, and that what it left to the lane is left at one head only.
import { describe, expect, it } from "@effect/vitest";
import { Job } from "@mergeloop/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

describe("getting a PR ready off the lane", () => {
  it.effect(
    "waits on a PR's checks off the lane only as long as a job would: then the lane takes it",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Pending");
        }),
      );
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(yield* run.lane()).toEqual([[1, 'Held(PrepChecks { waiting: ["ci"] })']]);
          expect(run.rebase.rebases).toBe(0);
          yield* TestClock.adjust(Duration.sum(Job.CHECKS_TIMEOUT, Duration.minutes(1)));
          yield* run.tick();
          expect(run.rebase.rebases, "the lane took it").toBe(1);
        }),
        run.layer,
      );
    },
  );

  it.effect("what it left to the lane at one head it takes up again at another", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    run.prepLeave(1, "an-earlier-head");
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(PrepFixing)"]]);
        expect(yield* run.prepAsked()).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
