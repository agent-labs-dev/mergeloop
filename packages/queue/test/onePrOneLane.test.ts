// A PR is in one lane at a time, differing from the Rust on purpose. Layer 1 of stack 10 on
// `release` is taken off the stack and retargeted to `main` while release's lane still holds the
// stack: main waits for release to let it go, as release's next sync does once its job or merge
// ends. Only then does main take PR 1, so the two lanes never act on it at once: one rebase of its
// branch at a time, one merge comment, and main's notes are main's alone.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

/** Stack 10 of PRs 1 and 2 on `release`, both labelled, its checks passing. */
const stackOnRelease = (more: (s: State) => void) =>
  Run.onTheLane(
    new Fake((s) => {
      s.config = Option.some("version: 1\nbranches: [release]\n");
      s.addBranch("release");
      s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      s.pr(1).baseRefName = "release";
      s.pr(1).stack = Option.some({ number: pr(10), baseRefName: "release" });
      s.pr(2).stack = Option.some({ number: pr(10), baseRefName: "release" });
      s.required = ["ci"];
      s.checks.set("ci", "Passed");
      more(s);
    }),
  );

/** PR 1 taken off the stack, and onto `main`. */
const moveToMain = (run: Run) => {
  run.gh.state.pr(1).stack = Option.none();
  run.gh.state.pr(1).baseRefName = "main";
  run.gh.state.stacks.set(pr(10), [pr(2)]);
};

/** Holds release's first rebase for 5 minutes; records each rebase of PR 1's branch, by trunk. */
const slowReleaseRebase = (run: Run) => {
  const seen = { held: false, onPr1: [] as Array<string> };
  run.rebase.custom = (job) => {
    if (job.layers.some((l) => l.number === 1)) seen.onPr1.push(job.trunk);
    if (job.trunk === "release" && !seen.held) {
      seen.held = true;
      return {
        after: Duration.minutes(5),
        result: { kind: "event", event: { kind: "Rebased", head: "pr-2-rel", base: job.trunkSha } },
      };
    }
    return { result: run.rebase.rebase(job, "resolve") };
  };
  return seen;
};

const mergedSaid = (run: Run, n: number) =>
  run.commentsOn(n).filter((c) => c.startsWith("Merged as "));

describe("a PR in one lane at a time", () => {
  it.effect("main rebases a layer only once release's rebase of its stack has ended", () => {
    const run = stackOnRelease(() => {});
    const seen = slowReleaseRebase(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.held));
        moveToMain(run);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        // Release's rebase is in flight: main starts none on PR 1's branch.
        expect(seen.onPr1).toEqual(["release"]);
        expect(run.merged()).toEqual([]);
        yield* TestClock.adjust(Duration.minutes(5));
        yield* run.tick();
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(seen.onPr1).toEqual(["release", "main"]);
        expect(run.merged()).toContain(1);
        // Nothing of release's is said on PR 1 after it merged.
        const said = run.commentsOn(1);
        const at = said.findIndex((c) => c.startsWith("Merged as "));
        expect(said.slice(at + 1).filter((c) => c.startsWith("Rebased to "))).toEqual([]);
        expect(mergedSaid(run, 1)).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("each PR merges once, said with its own commit", () => {
    const run = stackOnRelease((s) => {
      s.actions = true;
      s.flaky = true;
      s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
    });
    return Effect.provide(
      Effect.gen(function* () {
        run.gh.state.mergePending = 10;
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.flakes(), (fs) => fs.some((f) => f.pr === 1 && f.kind === "passed")),
        );
        moveToMain(run);
        run.gh.state.mergePending = 0;
        yield* TestClock.adjust(Duration.seconds(15));
        yield* run.tick();
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(run.merged()).toEqual([2, 1]);
        const one = mergedSaid(run, 1);
        const two = mergedSaid(run, 2);
        expect(one).toHaveLength(1);
        expect(two).toHaveLength(1);
        expect(one[0]).not.toEqual(two[0]);
      }),
      run.layer,
    );
  });

  it.effect("release letting the layer go forgets none of main's notes of it", () => {
    const run = stackOnRelease((s) => {
      s.actions = true;
      s.flaky = true;
    });
    return Effect.provide(
      Effect.gen(function* () {
        // Release asks GitHub to merge the stack, which stays pending.
        run.gh.state.mergePending = 100;
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => run.gh.log.some(([n]) => n === "mergeStatus")));
        moveToMain(run);
        yield* TestClock.adjust(Duration.seconds(15));
        yield* run.tick();
        // Release's merge is pending: main takes nothing of PR 1.
        expect((yield* run.kinds(pr(1))).filter((k) => k === "enqueued")).toHaveLength(1);
        // Release merges PR 2, and lets PR 1 go; then main takes it, its first run fails and
        // passes run again.
        run.gh.state.mergePending = 0;
        run.gh.state.checksOn.set("pr-1-r2", new Map([["ci", "Failed"]]));
        yield* TestClock.adjust(Duration.seconds(15));
        yield* run.tick();
        for (let i = 0; i < 5 && !run.merged().includes(1); i++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
        }
        expect(run.merged()).toEqual([2, 1]);
        expect(run.gh.state.reran).toEqual(["pr-1-r2"]);
        expect(mergedSaid(run, 1)[0]).toContain("likely flaky");
      }),
      run.layer,
    );
  });

  it.effect("release letting the layer go keeps main's record of the jobs it ran again", () => {
    const run = stackOnRelease((s) => {
      s.actions = true;
      s.flaky = true;
    });
    const seen = slowReleaseRebase(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.held));
        moveToMain(run);
        run.gh.state.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        run.gh.state.checksOn.set("pr-1-r2", new Map([["ci", "Failed"]]));
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        // Release's rebase is still in flight: main has run nothing again on PR 1.
        expect(run.gh.state.reran).toEqual([]);
        // Release's rebase ends, it lets PR 1 go, and main takes it.
        for (let i = 0; i < 8 && !run.merged().includes(1); i++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
        }
        expect(run.merged()).toContain(1);
        expect(run.gh.state.reran).toHaveLength(1);
        expect(yield* run.kinds(pr(1))).toContain("rerun-passed");
        expect(mergedSaid(run, 1)[0]).toContain("likely flaky");
      }),
      run.layer,
    );
  });

  it.effect("two lanes each holding a PR the other's unit wants let go, and both merge", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.addStack(pr(20), [pr(3), pr(4)], [pr(3), pr(4)]);
        for (const n of [1, 2])
          s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
        s.pr(1).baseRefName = "release";
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
      }),
    );
    // Each lane's first rebase takes 5 minutes.
    const held = new Set<string>();
    run.rebase.custom = (job) => {
      if (!held.has(job.trunk)) {
        held.add(job.trunk);
        return { after: Duration.minutes(5), result: run.rebase.rebase(job, "resolve") };
      }
      return { result: run.rebase.rebase(job, "resolve") };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => held.size === 2));
        // Release's stack takes PR 3 from main's, and main's PR 2 from release's.
        const s = run.gh.state;
        s.stacks.set(pr(10), [pr(1), pr(3)]);
        s.stacks.set(pr(20), [pr(4), pr(2)]);
        s.pr(3).stack = Option.some({ number: pr(10), baseRefName: "release" });
        s.pr(3).baseRefName = s.pr(1).headRefName;
        s.pr(4).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(4).baseRefName = "main";
        s.pr(2).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(2).baseRefName = s.pr(4).headRefName;
        for (let i = 0; i < 20 && run.merged().length < 4; i++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tryTick();
        }
        expect([...run.merged()].sort()).toEqual([1, 2, 3, 4]);
      }),
      run.layer,
    );
  });

  it.effect("a new stack on main with a layer release holds waits for release", () => {
    const run = stackOnRelease((s) => {
      s.addPr(pr(5));
    });
    const seen = slowReleaseRebase(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.held));
        // PR 1 becomes the bottom layer of a new stack 30 on main, under PR 5.
        moveToMain(run);
        const s = run.gh.state;
        s.stacks.set(pr(30), [pr(1), pr(5)]);
        s.pr(1).stack = Option.some({ number: pr(30), baseRefName: "main" });
        s.pr(5).stack = Option.some({ number: pr(30), baseRefName: "main" });
        s.pr(5).baseRefName = s.pr(1).headRefName;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(seen.onPr1).toEqual(["release"]);
        for (let i = 0; i < 8 && !run.merged().includes(5); i++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
        }
        expect(seen.onPr1).toEqual(["release", "main"]);
        expect([...run.merged()].sort()).toEqual([1, 2, 5]);
      }),
      run.layer,
    );
  });

  it.effect(
    "a stack on main that a layer release holds joins is held in its place until release lets it go",
    () => {
      const run = stackOnRelease((s) => {
        s.addStack(pr(20), [pr(3)], [pr(3)]);
      });
      // Each lane's first rebase takes 10 minutes; each rebase is recorded by trunk, unit and layers.
      const jobs: Array<string> = [];
      const held = new Set<string>();
      run.rebase.custom = (job) => {
        jobs.push(`${job.trunk} ${job.number} ${job.layers.map((l) => l.number).join(",")}`);
        if (!held.has(job.trunk)) {
          held.add(job.trunk);
          return { after: Duration.minutes(10), result: run.rebase.rebase(job, "resolve") };
        }
        return { result: run.rebase.rebase(job, "resolve") };
      };
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.webhook();
          yield* run.alarms(Effect.sync(() => held.size === 2));
          // PR 1 joins stack 20 on main, under PR 3.
          moveToMain(run);
          const s = run.gh.state;
          s.stacks.set(pr(20), [pr(1), pr(3)]);
          s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
          s.pr(3).baseRefName = s.pr(1).headRefName;
          for (let i = 0; i < 15 && !run.merged().includes(3); i++) {
            yield* TestClock.adjust(Duration.minutes(1));
            yield* run.tick();
          }
          expect([...run.merged()].sort()).toEqual([1, 2, 3]);
          // Main held stack 20 in its place while release held PR 1, and took it whole once
          // release let go: never dequeued nor queued again, and nothing said of the hold.
          const kinds = yield* run.kinds(pr(3));
          expect(kinds.filter((k) => k === "dequeued")).toEqual([]);
          expect(kinds.filter((k) => k === "enqueued")).toHaveLength(1);
          expect(kinds).toContain("held");
          expect(kinds).toContain("released");
          const said = run.commentsOn(pr(3)).join("\n");
          expect(said).not.toContain("'s queue");
          expect(said).not.toContain("No longer on hold");
          expect(jobs.indexOf("release 10 2")).toBeGreaterThan(-1);
          expect(jobs.indexOf("main 20 1,3")).toBeGreaterThan(jobs.indexOf("release 10 2"));
        }),
        run.layer,
      );
    },
  );
});
