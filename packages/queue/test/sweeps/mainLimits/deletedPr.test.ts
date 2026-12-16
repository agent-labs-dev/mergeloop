// Main's own, kept failing until main's failure paths are fixed (a follow-up, not this change):
// a PR GitHub no longer has is ejected at `JOB_ERRORS_FOR`, or holds its tick, rather than leaving.
// A PR GitHub no longer has (deleted, or moved to another repo) leaves the queue as left, waiting
// or running, and the PR behind it merges. Differs from the Rust on purpose, which ejected a
// running one at `JOB_ERRORS_FOR`.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;

const left = (run: Run, n: number) =>
  Effect.map(run.exits(), (es) => es.filter(([m]) => m === n).map(([, o]) => o));

describe("a PR GitHub no longer has", () => {
  it.effect.fails("leavesAsLeftWhileItRuns", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.required = ["ci"];
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.kinds(pr(1)), (k) => k.includes("published")),
          200,
        );
        run.gh.state.prs.delete(pr(1));
        yield* run.alarms(() => run.merged().includes(pr(2)), 400);
        expect(yield* left(run, 1)).toEqual(["dequeued"]);
        expect((yield* run.messages(pr(1), "dequeued")).join()).toContain("no such PR");
      }),
      run.layer,
    );
  });

  it.effect.fails("leavesAsLeftWhileItWaits", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.required = ["ci"];
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.kinds(pr(2)), (k) => k.includes("enqueued")),
          200,
        );
        run.gh.state.prs.delete(pr(2));
        run.gh.state.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
        yield* run.alarms(() => run.merged().includes(pr(1)), 400);
        yield* run.alarms(
          Effect.map(left(run, 2), (o) => o.length > 0),
          200,
        );
        expect(yield* left(run, 2)).toEqual(["dequeued"]);
      }),
      run.layer,
    );
  });
});
