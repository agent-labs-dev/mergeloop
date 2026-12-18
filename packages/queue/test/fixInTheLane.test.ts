// A fix in the lane, past what the Rust's own tests hold: a fix that brings its PR up to the trunk
// first, a fix of a stack's upper layer, a re-check after a fix that took time, what a re-check
// records and says, and a re-check of a stack's lower layer whose check CI skipped. In the
// requester's `loop` project each job here runs through the adapter, but for a test's own sandbox,
// which stays on the script.
import { describe, expect, it } from "@effect/vitest";
import { Loop, type SandboxJob } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const FAILED = "mergeloop:failed";

/** `ci` fails on the PR's every commit. */
const failingCi = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.checks.set("ci", "Failed");
};

/** When each of PR `n`'s events of `kind` was recorded, in ms, oldest first. */
const timesOf = (n: number, kind: string) =>
  Effect.map(
    Effect.flatMap(RepoStore, (s) => s.events(Option.none(), 1_000_000)),
    (es) =>
      es
        .filter((e) => e.pr === n && e.kind === kind)
        .map((e) => Date.parse(e.at))
        .reverse(),
  );

describe("a fix in the lane", () => {
  it.effect(
    "of a PR behind its trunk brings it up to the trunk first, says so, and merges on the trunk's checks with no fix",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Passed");
          // Its rebase's checks fail, and by its fix the trunk has moved on again.
          s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
          s.behind.push("pr-1-v0", "pr-1-r1");
        }),
      );
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(run.rebase.fixes).toEqual([]);
          expect(run.merged()).toEqual([1]);
          const head = run.gh.state.head(1 as never);
          expect(run.commentsOn(1)).toContain(
            `Rebased to ${head}, as the fix needs what \`main\` has. Waiting for checks.`,
          );
        }),
        run.layer,
      );
    },
  );

  it.effect("of a stack's upper layer goes onto the layer below as the run holds it", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addStack(10 as never, [1, 2] as never, [2] as never);
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
        s.checksOn.set("pr-2-r1", new Map([["ci", "Failed"]]));
      }),
    );
    const bases: Array<[string, string]> = [];
    run.rebase.custom = (job: SandboxJob) => {
      if (job.task === "fix") {
        bases.push([job.base, run.gh.state.head(1 as never)]);
        return { result: run.rebase.fix(job, job.layer, job.head) };
      }
      if (job.task === "recheck") return { result: run.rebase.recheck(job, job.layer, job.head) };
      return { result: run.rebase.rebase(job, job.conflicts) };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(1);
        expect(bases).toHaveLength(1);
        const [base, below] = bases[0] ?? [];
        expect(base).toBe(below);
        expect(run.merged()).toEqual([1, 2]);
      }),
      run.layer,
    );
  });

  it.effect(
    "a re-check after a fix that took time waits out the grace from its own publish",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.checks.set("ci", "Failed");
        }),
      );
      run.rebase.fixGivesUp = "the agent gave up: a flaky test";
      run.rebase.recheckPasses = true;
      run.rebase.delay = Duration.times(Loop.NO_CHECKS_GRACE, 2);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect((yield* run.kinds(1)).at(-1)).toBe("merged");
          const published = (yield* timesOf(1, "published")).at(-1) ?? Number.NaN;
          const merged = (yield* timesOf(1, "merged")).at(-1) ?? Number.NaN;
          expect(merged - published).toBeGreaterThanOrEqual(
            Duration.toMillis(Loop.NO_CHECKS_GRACE),
          );
        }),
        run.layer,
      );
    },
  );

  it.effect("a re-check is recorded, and said on the PR, with the checks it runs again", () => {
    const run = Run.onTheLane(new Fake(failingCi));
    run.rebase.fixGivesUp = "the agent gave up: a flaky test";
    run.rebase.recheckPasses = true;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.messages(1, "rechecking")).toEqual(["ci"]);
        expect(run.commentsOn(1)).toContain(
          "The agent found nothing to fix in the code for ci. Running the checks again.",
        );
      }),
      run.layer,
    );
  });

  it.effect(
    "a re-check of a stack's lower layer whose check CI skipped there does not pass, though the layers above pass",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [2] as never);
          s.required = ["ci"];
          s.checks.set("ci", "Passed");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        }),
      );
      run.rebase.fixGivesUp = "the agent gave up: a flaky test";
      run.rebase.recheckReportsSkipped = true;
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(run.rebase.fixes).toHaveLength(1);
          expect(run.merged()).toEqual([]);
          expect(run.labels(2)).toEqual([FAILED]);
        }),
        run.layer,
      );
    },
  );
});
