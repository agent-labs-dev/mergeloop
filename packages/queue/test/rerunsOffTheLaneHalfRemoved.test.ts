// A rerun's row for a layer of a stack held for another lane, whose label its author took off:
// the stack's removal waits half done, its entry kept in its lane, so the row is judged in its
// lane. At its deadline it is refused once, as GitHub never started the jobs; no fix starts, as
// the stack leaves the queue once the other lane lets its PR go, and nothing is asked again.
import { expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const GETTING_READY =
  "Getting ready to merge: MergeLoop settles any conflict and sees its checks pass, fixing them if it can. It keeps its place in the queue.";
const LEFT = "Left the queue: the `mergeloop` label was removed. Add it again to queue it.";

const rerunRows = Effect.map(
  Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
  (rows) => rows.filter((r) => r.id.includes("/rerun/")),
);

it.effect("a held stack's layer, its label off, at its deadline: refused once, no fix", () => {
  const run = Run.new(
    new Fake((s) => {
      s.config = Option.some("version: 1\nbranches: [release]\n");
      s.addBranch("release");
      s.required = ["ci"];
      s.checks.set("ci", "Passed");
      s.actions = true;
      s.rerunNeverStarts = true;
      // Release runs stack 10 of PRs 1 and 2 for 15 minutes; main's stack 20 of PR 3 gets ready,
      // its `ci` failed, a rerun asked and never started.
      s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      s.pr(1).baseRefName = "release";
      for (const n of [1, 2])
        s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
      s.addStack(pr(20), [pr(3)], [pr(3)]);
      s.checksOn.set(s.head(pr(3)), new Map([["ci", "Failed"]]));
    }),
  ).jobsBesideTheLane(true);
  run.rebase.maxRebases = 30;
  const started = new Set<string>();
  run.rebase.custom = (job) => {
    started.add(job.trunk);
    return {
      after: Duration.minutes(job.trunk === "release" ? 15 : 0),
      result: run.rebase.rebase(job, "resolve"),
    };
  };
  const tick = (d: Duration.Input) =>
    Effect.gen(function* () {
      yield* TestClock.adjust(d);
      yield* run.tick();
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.webhook();
      yield* run.alarms(Effect.map(rerunRows, (rows) => started.has("release") && rows.length > 0));
      // PR 1 to the bottom of stack 20: main holds it for release. Then PR 3's label off.
      const s = run.gh.state;
      s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
      s.pr(1).baseRefName = "main";
      s.stacks.set(pr(10), [pr(2)]);
      s.stacks.set(pr(20), [pr(1), pr(3)]);
      s.pr(3).baseRefName = s.pr(1).headRefName;
      yield* tick("20 seconds");
      expect(yield* run.lane()).toContainEqual([
        20,
        'Held(OtherQueue { trunk: "release", number: 1, over: PrepChecks { waiting: ["ci"] } })',
      ]);
      s.pr(3).labels = [];
      yield* tick("20 seconds");
      expect(yield* rerunRows).toEqual([]);
      expect(yield* run.messages(3, "rerun-failed")).toEqual([
        "GitHub did not start the failed jobs again within 2 minutes",
      ]);
      expect((yield* run.flakes()).filter((f) => f.kind === "refused").map((f) => f.pr)).toEqual([
        3,
      ]);
      // Release lets PR 1 go; the removal ends, and nothing more is asked or fixed.
      for (let i = 0; i < 20 && !run.merged().includes(2); i++) yield* tick("1 minute");
      for (let i = 0; i < 3; i++) yield* tick("1 minute");
      expect(run.merged()).toEqual([2]);
      expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([]);
      expect(run.gh.state.reran).toEqual([]);
      expect(run.rebase.fixes).toEqual([]);
      for (const n of [1, 3]) expect(run.labels(pr(n))).toEqual([]);
      expect(yield* run.kinds(pr(3))).toEqual([
        "enqueued",
        "held",
        "rerunning",
        "held",
        "rerun-failed",
        "dequeued",
      ]);
      expect(run.commentsOn(pr(3))).toEqual([GETTING_READY, LEFT]);
    }),
    run.layer,
  );
});
