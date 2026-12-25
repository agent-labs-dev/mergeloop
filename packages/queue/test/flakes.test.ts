// The failed jobs run again, as the store keeps them through a step: the Rust's
// `flakes_keep_each_lane_and_each_layer_until_reported` (`crates/mergepatrol/src/queue.rs`), by PR
// where the Rust kept them by lane, and what a step that is cut short leaves of them.
import { describe, expect } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import type { Checks } from "@mergeloop/github";
import { FlakyJobs, Pending } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { test } from "./support/conformance.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const job = (name: string): Checks.FailedJob => ({
  name,
  url: name,
  cause: { kind: "step", step: "s" },
});

/** A step at `now`, whose writes `commit` keeps. */
const step = (now = 1) => new Pending(`flakes-${now}`, now);
const commit = (p: Pending) => p.commit(Option.none());

describe("the failed jobs run again, kept in the store", () => {
  test(
    "keepEachPrAndEachLayerUntilReported",
    () => Run.onTheLane(new Fake(() => {})),
    () =>
      Effect.gen(function* () {
        // Reruns of one commit, as its workflows fail one after another, add up.
        let p = step();
        yield* FlakyJobs.ranAgain(p, [pr(1)], "a", [job("test")]);
        yield* FlakyJobs.ranAgain(p, [pr(1), pr(3)], "a", [job("e2e")]);
        yield* commit(p);
        p = step(2);
        const both = yield* FlakyJobs.reportPassed(p, [pr(1), pr(3)], "a");
        expect(Option.map(both, (b) => b.prs)).toEqual(Option.some([1, 3]));
        expect(Option.getOrThrow(both).each.split("; ")).toHaveLength(2);
        // PR 3 ran `e2e` alone, but its note is of the commit: both jobs, as the Rust's.
        yield* commit(p);

        // One commit queued for two PRs keeps each PR's.
        p = step(3);
        yield* FlakyJobs.ranAgain(p, [pr(1)], "b", [job("test")]);
        yield* FlakyJobs.ranAgain(p, [pr(2)], "b", [job("lint")]);
        yield* commit(p);
        // Read until a step reporting it commits, so a step cut short reports it again.
        const cut = step(4);
        expect(Option.isSome(yield* FlakyJobs.reportPassed(cut, [pr(1)], "b"))).toBe(true);
        p = step(5);
        const one = yield* FlakyJobs.reportPassed(p, [pr(1)], "b");
        expect(Option.map(one, (o) => o.prs)).toEqual(Option.some([1]));
        expect(Option.getOrThrow(one).each).not.toContain("lint");
        yield* commit(p);
        expect(yield* FlakyJobs.reportPassed(step(6), [pr(1)], "b")).toEqual(Option.none());
        expect(Option.isSome(yield* FlakyJobs.reportPassed(step(6), [pr(2)], "b"))).toBe(true);

        // A stack's PR keeps a note for each layer's commit, once per commit, in commit order.
        const notes = yield* FlakyJobs.notes(step(7), pr(1));
        expect(Option.getOrThrow(notes).split("\n\n")).toHaveLength(2);
        expect(yield* FlakyJobs.notes(step(7), pr(9))).toEqual(Option.none());

        // Forgotten as its PR leaves; another PR's, and a refusal, stay.
        p = step(8);
        FlakyJobs.refusedRerun(p, pr(1), "a");
        p.forgetFlakes(pr(1));
        yield* commit(p);
        expect(yield* FlakyJobs.notes(step(9), pr(1))).toEqual(Option.none());
        expect(yield* FlakyJobs.rerunRefused(step(9), pr(1), "a")).toBe(true);
        expect(yield* FlakyJobs.rerunRefused(step(9), pr(1), "b")).toBe(false);
        expect(yield* FlakyJobs.rerunRefused(step(9), pr(2), "a")).toBe(false);
        expect(Option.isSome(yield* FlakyJobs.reportPassed(step(9), [pr(2)], "b"))).toBe(true);
      }),
  );

  test(
    "aJobAskedToRunAgainTwiceIsNotedOnce",
    () => Run.onTheLane(new Fake(() => {})),
    (run) =>
      Effect.gen(function* () {
        const p = step();
        yield* FlakyJobs.ranAgain(p, [pr(1)], "a", [job("test")]);
        yield* FlakyJobs.ranAgain(p, [pr(1)], "a", [job("test")]);
        yield* commit(p);
        const [row] = yield* run.flakes();
        expect(JSON.parse(row?.body ?? "[]")).toHaveLength(1);
        const passed = yield* FlakyJobs.reportPassed(step(2), [pr(1)], "a");
        expect(Option.getOrThrow(passed).each.split("; ")).toHaveLength(1);
      }),
  );

  // A step reads its own drops and forgets over the store's, as it reads its own sets.
  test(
    "aStepReadsItsOwnDropAndForgetOfAFlake",
    () => Run.onTheLane(new Fake(() => {})),
    () =>
      Effect.gen(function* () {
        let p = step();
        yield* FlakyJobs.ranAgain(p, [pr(1)], "a", [job("test")]);
        yield* FlakyJobs.ranAgain(p, [pr(1)], "b", [job("test")]);
        FlakyJobs.refusedRerun(p, pr(1), "c");
        yield* commit(p);
        const kept = (q: Pending) =>
          Effect.map(q.flakesOf(pr(1)), (fs) => fs.map((f) => [f.head, f.kind]));
        p = step(2);
        p.dropFlake(pr(1), "a", "reran");
        expect(yield* kept(p)).toEqual([
          ["b", "reran"],
          ["c", "refused"],
        ]);
        // Forgotten as the PR leaves: a refusal stays.
        p.forgetFlakes(pr(1));
        expect(yield* kept(p)).toEqual([["c", "refused"]]);
      }),
  );

  test(
    "aStepTakingAnothersWritesKeepsItsFlakes",
    () => Run.onTheLane(new Fake(() => {})),
    (run) =>
      Effect.gen(function* () {
        const p = step();
        const part = step();
        FlakyJobs.refusedRerun(part, pr(1), "a");
        p.absorb(part);
        yield* commit(p);
        expect((yield* run.flakes()).map((f) => [f.pr, f.head, f.kind])).toEqual([
          [1, "a", "refused"],
        ]);
      }),
  );
});
