// What the review gate is asked, and where: the Rust's `review_hold` at the sync's screening and
// before a merge. The gate decides nothing here: a recording gate answers as a test sets it.
//
// - `hold` is asked with the lane's trunk, where the bottom layer's changes start, and with the
//   PRs as the step read them: when nothing holds, the gate shows that on GitHub itself (the
//   Rust's `pass_review`), from the same answer.
// - In a merge's one screening, the gate is asked before the screening's last read of the PRs,
//   and that read is the last call before the merge.
// - Nothing is told the gate after a rebase: whether an approval reaches the head the queue made
//   is the gate's own comparison, on its next `hold`.
// - What the gate writes (its reviews, through `step.writeRows`, and its events, through
//   `step.record`) commits with the step that asked it, or not at all.
// - A gate that cannot read its reviews waits, on every path, and never counts as the PR's
//   failure; a rate limit it meets reaches the loop as a rate limit.
import { describe, expect, it } from "@effect/vitest";
import { BillingUnavailable, Loop, NotPorted, Queue, ReviewUnavailable } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { type Env, intentsStoredBefore, Run } from "./support/Run.ts";
import {
  against,
  behind,
  checkedAtOnce,
  gate,
  MIN,
  orderings,
  PATHS,
  starts,
  until,
  untilMergeNotAsked,
  wake,
} from "./support/reviewSeam.ts";

describe("the review gate's asks", () => {
  it.effect("asksWithTheLanesTrunkTheHeadsItMergesAndThePrsAsRead", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([1]);
        expect(g.asked.length).toBeGreaterThanOrEqual(3);
        expect(g.asked.every((a) => a.trunk === "main")).toBe(true);
        expect(g.asked.every((a) => a.layers.join() === "1")).toBe(true);
        expect(g.asked.at(-1)?.heads).toEqual([[1, "pr-1-r1"]]);
      }),
    );
  });

  // The closed loop's merge window: the screening's last read of the PRs is the last call before
  // the merge. The gate, and whatever it writes on GitHub, comes before that read.
  it.effect("asksTheGateBeforeTheMergesLastReadWhichIsTheLastCallBeforeIt", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([1]);
        const merge = g.calls.lastIndexOf("merge");
        const read = g.calls.slice(0, merge).lastIndexOf("pullRequest");
        expect(read).toBe(merge - 1);
        expect(g.calls.slice(0, merge).lastIndexOf("review.hold")).toBeLessThan(read);
      }),
    );
  });

  // A fork: its pin is judged on that last read too.
  it.effect("asksTheGateBeforeAForksLastReadAndItsPin", () => {
    const run = Run.new(new Fake((s) => s.addForkPr(1)));
    run.config = { ...run.config, webhooks: true };
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        const merge = g.calls.lastIndexOf("merge");
        const read = g.calls.slice(0, merge).lastIndexOf("pullRequest");
        expect(read).toBe(merge - 1);
        expect(g.calls.slice(0, merge).lastIndexOf("review.hold")).toBeLessThan(read);
      }),
    );
  });

  it.effect("mergesNothingTheGateHolds", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    g.hold(() => Option.some({ kind: "reviewing" }));
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([]);
        g.hold(() => Option.none());
        yield* until(run, 20);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // A review the gate holds for from the merge's own asks on: nothing merges.
  for (const from of [1, 2, 3]) {
    it.effect(`mergesNothingHeldFromAsk${from}On`, () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      const g = gate(run);
      let asks = 0;
      g.hold(() => (++asks >= from ? Option.some({ kind: "reviewing" }) : Option.none()));
      return against(
        run,
        Effect.gen(function* () {
          yield* wake;
          yield* until(run, 10);
          expect(run.merged()).toEqual([]);
          expect(asks).toBeGreaterThanOrEqual(from);
        }),
      );
    });
  }
});

describe("what the gate writes", () => {
  // Every ask's row and event commit with its step: at the sync, before the merge, and in the
  // merge's screening.
  // Each head the gate decides: its row and its event commit with the step that decided it, once.
  it.effect("commitsEachDecisionsRowAndEventWithItsStep", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([1]);
        const events = yield* (yield* RepoStore).events(Option.some(1 as never), 1_000);
        const noted = events.filter((e) => e.kind === "review-noted").map((e) => e.message);
        // Two heads: the PR's own, and the one its rebase published.
        expect(g.written).toHaveLength(2);
        expect(noted.toSorted()).toEqual(g.written.toSorted());
      }),
    );
  });

  // The sync made while a job runs commits what the gate wrote with the step it runs in.
  it.effect("commitsTheRowsOfTheSyncMadeWhileAJobRuns", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addPr(1);
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
        s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      }),
    );
    const g = gate(run);
    run.at(2 * MIN, (s) => s.addPr(2));
    run.at(20 * MIN, (s) => {
      s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.alarms(() => run.merged().includes(1), 3_000);
        expect(g.asked.some((a) => a.heads.some(([n]) => n === 2))).toBe(true);
        const store = yield* RepoStore;
        const noted = [
          ...(yield* store.events(Option.some(1 as never), 1_000)),
          ...(yield* store.events(Option.some(2 as never), 1_000)),
        ]
          .filter((e) => e.kind === "review-noted")
          .map((e) => e.message);
        expect([...new Set(noted)].toSorted()).toEqual([...g.written].toSorted());
        expect(g.written.length).toBeGreaterThanOrEqual(2);
        // Each decision committed is shown GitHub once its step committed.
        expect(g.written.filter((w) => !g.after.includes(w))).toEqual([]);
      }),
    );
  });

  // A step that fails after the gate answered commits neither its row nor its event: the next
  // step asks again, and both are kept, together.
  it.effect("keepsNeitherRowNorEventOfAStepThatFailed", () => {
    const run = Run.new(new Fake(behind));
    const g = gate(run);
    // Twice, the plan cannot be read just after the gate answered: those steps fail.
    let armed = false;
    let failures = 0;
    const hold = run.review?.hold;
    if (hold === undefined) throw new Error("no gate");
    run.review = {
      hold: (...args) =>
        Effect.tap(hold(...args), () =>
          Effect.sync(() => {
            armed = failures < 2;
          }),
        ),
    };
    run.billing = {
      gate: () =>
        Effect.suspend(() => {
          if (!armed) return Effect.succeedNone;
          armed = false;
          failures += 1;
          return Effect.fail(new BillingUnavailable({ reason: "down" }));
        }),
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 20);
        expect(run.merged()).toEqual([1]);
        expect(failures).toBe(2);
        const events = yield* (yield* RepoStore).events(Option.some(1 as never), 1_000);
        const noted = events.filter((e) => e.kind === "review-noted").map((e) => e.message);
        expect(noted.toSorted()).toEqual(g.written.toSorted());
        expect(g.written.length).toBeLessThan(g.asked.length);
      }),
    );
  });

  // Nothing is told the gate after a rebase, whoever ran it: it compares the new head itself.
  it.effect("tellsTheGateNothingAfterARebaseButAsksOfThePublishedHead", () => {
    const run = Run.new(new Fake(behind));
    run.prep = {
      read: () => Effect.succeed({ held: new Map(), marks: new Map() }),
      hold: () => Effect.succeedNone,
      takesAgentWork: () => Effect.succeed(true),
      conflicted: () => Effect.void,
      beside: () => Effect.succeed(false),
    };
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 20);
        expect(run.merged()).toEqual([1]);
        expect(Object.keys(run.review ?? {})).toEqual(["hold"]);
        expect(g.asked.some((a) => a.heads.some(([, h]) => h === "pr-1-r1"))).toBe(true);
      }),
    );
  });
});

describe("a fork whose author pushed after the publish", () => {
  // The gate is told nothing of the head the job published, which GitHub does not show: what it
  // is asked of that head it compares itself, and nothing merges it.
  it.effect("tellsTheGateNothingAndMergesNothingOfThePublishedHead", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addForkPr(1);
        s.required = ["ci"];
        s.strict = true;
        s.behind.push("pr-1-v0");
      }),
    );
    run.config = { ...run.config, webhooks: true };
    const g = gate(run);
    const record = run.onCall;
    let published = false;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        record?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          if (published) {
            published = false;
            run.gh.state.push(1, "pr-1-author");
          }
          if (name === "sandbox.start") published = true;
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 30);
        expect(run.gh.state.head(1)).toBe("pr-1-author");
        expect(run.gh.state.mergedHeads).toEqual([]);
        expect(Object.keys(run.review ?? {})).toEqual(["hold"]);
        expect(
          g.calls.filter(
            (c) => c.startsWith("review.") && c !== "review.hold" && c !== "review.hold:held",
          ),
        ).toEqual([]);
      }),
    );
  });
});

describe("a review gate that cannot read its reviews", () => {
  // Past `JOB_ERRORS_FOR`: a failure counted toward the PR's would eject it.
  it.effect("atTheMergeWaitsAndNeverCountsAgainstThePr", () => {
    const run = Run.new(new Fake(behind));
    const g = gate(run);
    const record = run.onCall;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        record?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          if (name === "sandbox.start") g.failure.down = true;
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 45);
        expect(g.failure.down).toBe(true);
        expect(Option.isSome(yield* (yield* QueueStore).run("main"))).toBe(true);
        expect(yield* (yield* QueueStore).failingSince("main", 1)).toEqual(Option.none());
        expect(run.gh.state.mergeAsks).toBe(0);
        g.failure.down = false;
        yield* until(run, 60);
        expect(run.merged()).toEqual([1]);
        expect(starts(run)).toBe(1);
        expect(yield* run.kinds(1)).not.toContain("ejected");
      }),
    );
  });

  // The step fails, and says why: never a step that went on.
  it.effect("failsTheStepSayingTheReviewsCouldNotBeRead", () =>
    Effect.gen(function* () {
      const e = new ReviewUnavailable({ reason: "D1 is down" });
      expect(Loop.describe(e)).toBe("the reviews could not be read: D1 is down");
      const run = Run.new(new Fake(behind));
      const g = gate(run);
      const record = run.onCall;
      run.onCall = (n, name, args) =>
        Effect.andThen(
          record?.(n, name, args) ?? Effect.void,
          Effect.sync(() => {
            if (name === "sandbox.start") g.failure.down = true;
          }),
        );
      const failures = yield* against(
        run,
        Effect.gen(function* () {
          yield* wake;
          yield* until(run, 20);
          expect(g.failure.down).toBe(true);
          // Each step the gate is asked in fails, and says why.
          const q = yield* Queue;
          const seen: Array<string> = [];
          for (let i = 0; i < 20 && seen.length === 0; i++) {
            const r = yield* Effect.result(q.step());
            if (r._tag === "Failure") seen.push(r.failure.failure._tag);
            yield* TestClock.adjust(MIN);
          }
          return seen;
        }),
      );
      expect(failures).toEqual(["ReviewUnavailable"]);
    }),
  );

  // A rate limit the gate meets is the loop's: it waits until GitHub lifts it, failing nothing.
  it.effect("waitsOutARateLimitTheGateMeets", () => {
    const run = Run.new(new Fake(behind));
    const g = gate(run);
    const record = run.onCall;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        record?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          if (name === "sandbox.start") g.failure.limited = true;
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        // GitHub lifts the limit 30 minutes on.
        g.failure.until = (yield* Clock.currentTimeMillis) + 30 * MIN;
        yield* wake;
        yield* until(run, 20);
        expect(g.failure.limited).toBe(true);
        expect(yield* (yield* RepoStore).meta("rate_limit_until")).not.toEqual(Option.none());
        expect(run.gh.state.mergeAsks).toBe(0);
        expect(yield* (yield* QueueStore).failingSince("main", 1)).toEqual(Option.none());
        g.failure.limited = false;
        yield* run.alarms(() => run.merged().includes(1), 3_000);
        expect(run.merged()).toEqual([1]);
        expect(yield* run.kinds(1)).not.toContain("ejected");
      }),
    );
  });
});

/** A billing gate that tells its asks among the calls, and refuses while `refusing` says so. */
const billing = (run: Run, calls: Array<string>, refusing: () => boolean) => {
  run.billing = {
    gate: () =>
      Effect.suspend(() => {
        calls.push("billing");
        return refusing()
          ? Effect.fail(new NotPorted({ feature: "billing", where: "the merge's screening" }))
          : Effect.succeedNone;
      }),
    queued: () => Effect.void,
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
};

/** Runs `then` at the screening's first read of the PRs, after the hold before the merge. */
const atTheScreening = (run: Run, then: () => void) => {
  const record = run.onCall;
  let screening = false;
  run.onCall = (n, name, args) =>
    Effect.andThen(
      record?.(n, name, args) ?? Effect.void,
      Effect.sync(() => {
        if (name === "mergedAs") screening = true;
        if (screening && name === "pullRequest") {
          screening = false;
          then();
        }
      }),
    );
};

describe("the merge's screening and the gate", () => {
  // What the first read of the PRs and the plan can refuse is refused before the gate is asked:
  // the gate writes on GitHub only for a PR this step found mergeable but for its approval. The
  // last read is still the last call before the merge.
  it.effect("screensTheFirstReadAndThePlanBeforeAskingTheGate", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    billing(run, g.calls, () => false);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([1]);
        const merge = g.calls.lastIndexOf("merge");
        // The plan is asked of the repo as private as a read of it now says.
        expect(g.calls.slice(merge - 6, merge + 1)).toEqual([
          "pullRequest",
          "branchSha",
          "snapshot",
          "billing",
          "review.hold",
          "pullRequest",
          "merge",
        ]);
      }),
    );
  });

  // Unlabelled as the screening first reads it: the gate is not asked.
  it.effect("asksTheGateNothingOfAPrTheFirstReadRefuses", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    atTheScreening(run, () => {
      const pr = run.gh.state.pr(1 as never);
      pr.labels = pr.labels.filter((l) => l !== "mergeloop");
      g.calls.push("UNLABELLED");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([]);
        const at = g.calls.indexOf("UNLABELLED");
        expect(at).toBeGreaterThan(-1);
        expect(g.calls.slice(at).filter((c) => c.startsWith("review.hold"))).toEqual([]);
      }),
    );
  });

  // A PR that joined a stack as the screening first reads it: the gate is not asked.
  it.effect("asksTheGateNothingOfAPrTheFirstReadShowsInAStack", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    atTheScreening(run, () => {
      run.gh.state.pr(1 as never).stack = Option.some({ number: 10 as never, baseRefName: "main" });
      g.calls.push("STACKED");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([]);
        const at = g.calls.indexOf("STACKED");
        expect(at).toBeGreaterThan(-1);
        const step = g.calls.indexOf("configFile", at);
        const end = step === -1 ? g.calls.length : step;
        expect(g.calls.slice(at, end).filter((c) => c.startsWith("review.hold"))).toEqual([]);
      }),
    );
  });

  // A fork whose pin is gone as the screening first reads it: the gate is not asked.
  it.effect("asksTheGateNothingOfAForkWhosePinTheFirstReadShowsGone", () => {
    const run = Run.new(new Fake((s) => s.addForkPr(1)));
    run.config = { ...run.config, webhooks: true };
    const g = gate(run);
    atTheScreening(run, () => {
      const pr = run.gh.state.pr(1 as never);
      pr.labelEvents = [
        ...pr.labelEvents,
        { kind: "unlabeled", label: "mergeloop", at: Number.MAX_SAFE_INTEGER },
      ];
      g.calls.push("UNPINNED");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 10);
        expect(run.merged()).toEqual([]);
        const at = g.calls.indexOf("UNPINNED");
        expect(at).toBeGreaterThan(-1);
        const step = g.calls.indexOf("configFile", at);
        const end = step === -1 ? g.calls.length : step;
        expect(g.calls.slice(at, end).filter((c) => c.startsWith("review.hold"))).toEqual([]);
      }),
    );
  });

  // A plan that refuses the merge refuses it before the gate is asked.
  it.effect("asksTheGateNothingOfAMergeThePlanRefuses", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    let screening = false;
    atTheScreening(run, () => {
      screening = true;
    });
    billing(run, g.calls, () => screening);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([]);
        expect(screening).toBe(true);
        const refused = g.calls.indexOf("billing", g.calls.indexOf("mergedAs"));
        expect(refused).toBeGreaterThan(-1);
        const read = g.calls.lastIndexOf("pullRequest", refused);
        const between = g.calls.slice(read, refused + 1);
        expect(between.filter((c) => c.startsWith("review.hold"))).toEqual([]);
      }),
    );
  });

  // Both asks of one step (the hold before the merge and the screening) are handed the same step:
  // the gate sees what it decided at the first.
  it.effect("handsEveryAskOfOneStepTheSameStep", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([1]);
        const last = g.asked.at(-1);
        const before = g.asked.at(-2);
        expect(last).toBeDefined();
        expect(last?.step).toBe(before?.step);
      }),
    );
  });

  it.effect("asksOfAnotherTrunkWithThatTrunk", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addPr(1);
        s.retarget(1, "release");
      }),
    );
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([1]);
        expect(g.asked.length).toBeGreaterThanOrEqual(3);
        expect(g.asked.every((a) => a.trunk === "release")).toBe(true);
      }),
    );
  });

  it.effect("asksOfAStackAsAStack", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.alarms(() => run.merged().length === 2, 3_000);
        expect(g.asked.length).toBeGreaterThanOrEqual(3);
        expect(g.asked.every((a) => a.stacked && a.layers.join() === "1,2")).toBe(true);
      }),
    );
  });
});

describe("what the gate writes on GitHub", () => {
  // Only once its step committed: never for a step that failed. Its rows go into the repo's own
  // store, inside the step's transaction.
  it.effect("writesOnGitHubOnlyAfterItsStepCommitted", () => {
    const run = Run.new(new Fake(behind));
    const g = gate(run);
    let armed = false;
    let failures = 0;
    /** The asks of the steps that failed. */
    const failed: Array<string> = [];
    const hold = run.review?.hold;
    if (hold === undefined) throw new Error("no gate");
    run.review = {
      hold: (...args) =>
        Effect.tap(hold(...args), () =>
          Effect.sync(() => {
            armed = failures < 2;
          }),
        ),
    };
    run.billing = {
      gate: () =>
        Effect.suspend(() => {
          if (!armed) return Effect.succeedNone;
          armed = false;
          failures += 1;
          failed.push(`ask ${g.asked.length} at main`);
          return Effect.fail(new BillingUnavailable({ reason: "down" }));
        }),
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    return against(
      run,
      Effect.gen(function* () {
        g.rows.store = yield* RepoStore;
        yield* wake;
        yield* until(run, 20);
        expect(run.merged()).toEqual([1]);
        expect(failures).toBe(2);
        // Nothing of a step that failed reaches GitHub; each decision committed does.
        expect(g.after.filter((a) => failed.includes(a))).toEqual([]);
        expect(g.written.filter((w) => !g.after.includes(w))).toEqual([]);
      }),
    );
  });

  // A rate limit the gate meets writing after the commit is the loop's: kept, and waited out.
  it.effect("keepsARateLimitMetAfterTheCommit", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        g.failure.until = (yield* Clock.currentTimeMillis) + 30 * MIN;
        g.rows.limited = true;
        yield* wake;
        yield* run.tick();
        expect(g.rows.limited).toBe(false);
        expect(yield* (yield* RepoStore).meta("rate_limit_until")).toEqual(
          Option.some(String(g.failure.until)),
        );
        yield* run.alarms(() => run.merged().includes(1), 3_000);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });
});

describe("a rate limit met after a commit", () => {
  /** GitHub lifts the limit here: far ahead of any clock the queue reads in the test. */
  const UNTIL = 4_000_000_000_000;

  // It holds every trunk: the tick goes to no other trunk until it lifts.
  it.effect("stopsTheTicksOtherTrunks", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [main, release]\n");
        s.addPr(1);
        s.addPr(2);
        s.retarget(2, "release");
      }),
    );
    const g = gate(run);
    const times: Array<readonly [string, number]> = [];
    const hold = run.review?.hold;
    if (hold === undefined) throw new Error("no gate");
    run.review = {
      hold: (...args) =>
        Effect.flatMap(Clock.currentTimeMillis, (t) => {
          times.push([args[3], t]);
          return hold(...args);
        }),
    };
    return against(
      run,
      Effect.gen(function* () {
        g.failure.until = UNTIL;
        g.rows.limited = true;
        yield* wake;
        yield* run.tick();
        expect(g.calls).toContain("LIMITED");
        // The main trunk was asked; the release trunk, not before the limit lifts.
        expect(times.some(([trunk]) => trunk === "main")).toBe(true);
        expect(times.filter(([trunk, t]) => trunk === "release" && t < UNTIL)).toEqual([]);
      }),
    );
  });

  // Nor does the step make its other writes for after its commit: the next ask makes them.
  it.effect("stopsTheStepsOtherWritesAfterItsCommit", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
      }),
    );
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        g.failure.until = UNTIL;
        g.rows.limited = true;
        yield* wake;
        yield* run.tick();
        expect(g.calls).toContain("LIMITED");
        // The sync asked of #1, then of #2, in one step; #1's write met the limit.
        expect(g.asked.slice(0, 2).map((a) => a.heads[0]?.[0])).toEqual([1, 2]);
        expect(g.after).not.toContain("ask 2 at main");
      }),
    );
  });
});

describe("a review GitHub requires", () => {
  // Waiting for the review GitHub requires does not refuse the merge before the gate is asked:
  // its approval is what lifts it.
  it.effect("letsTheGatesApprovalLiftAReviewGitHubRequires", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    g.approving.on = true;
    atTheScreening(run, () => {
      run.gh.state.pr(1 as never).reviewDecision = Option.some("REVIEW_REQUIRED");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // The last read still refuses a PR waiting for it.
  it.effect("mergesNothingAReviewGitHubRequiresStillHolds", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    gate(run);
    atTheScreening(run, () => {
      run.gh.state.pr(1 as never).reviewDecision = Option.some("REVIEW_REQUIRED");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

// The generated orderings of the gate's decisions with GitHub's changes, sampled: every one is in
// the sweeps (`sweeps/reviewSeamOrderings.test.ts`).
orderings(true);

describe("a merge that waits for the review's rows", () => {
  // A gate whose every ask writes rows that change nothing: the merge waits once, then the step
  // fails, saying why, and waits as a failure does: never asked again at once, for ever.
  it.effect("waitsForTheRowsOnceThenFailsTheStep", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        const start = yield* Clock.currentTimeMillis;
        g.knobs.always = true;
        yield* wake;
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (t) => t >= start + 5 * MIN),
          500,
        );
        expect(run.merged()).toEqual([]);
        const committing = g.asked.filter((a) => a.trunk === "main").length;
        expect(committing).toBeLessThan(40);
        expect(yield* (yield* QueueStore).failingSince("main", 1 as never)).not.toEqual(
          Option.none(),
        );
      }),
    );
  });
});

describe("a merge whose review keeps writing rows at the same heads", () => {
  // The gate writes rows for PR 1 at every ask: its merge waits once at those heads, then fails
  // before GitHub is asked, intent and all, as a job's failure, until `JOB_ERRORS_FOR` ejects it.
  // The PR behind it is never starved.
  it.effect("ejectsItPastTheJobErrorsAndMergesThePrBehindIt", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
      }),
    );
    // Each failure runs the job again from its start, a rebase each time.
    run.rebase.maxRebases = 100;
    const g = gate(run);
    g.knobs.always = 1;
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, Duration.toMinutes(Loop.JOB_ERRORS_FOR) + 15);
        expect(yield* run.kinds(1)).toContain("ejected");
        expect(run.merged()).toEqual([2]);
        const lane = yield* run.savedLane("main");
        expect(Option.flatMap(lane, (l) => l.merging)).toEqual(Option.none());
      }),
    );
  });
});

describe("what a merge that waited for the review's rows leaves", () => {
  /** The heads a merge waits at for the gate's rows, as its wait keeps them: its run's, or its intent's. */
  const waited = (_n: number) =>
    Effect.gen(function* () {
      const run = yield* (yield* QueueStore).run("main");
      const lane = yield* (yield* RepoStore).loadLane("main");
      const ofRun = Option.flatMap(run, (r) => {
        const w = (r as { waiting?: { kind: string; waited?: string } }).waiting;
        return Option.fromUndefinedOr(w?.kind === "mergeAsk" ? w.waited : undefined);
      });
      const ofIntent = Option.flatMap(lane.merging, (m) => Option.fromUndefinedOr(m.waited));
      return Option.getOrElse(
        Option.orElse(ofRun, () => ofIntent),
        () => "",
      );
    });

  // The step that fails a merge before GitHub is asked drops its intent: the lane is left holding
  // nothing that only that step could clear. One wakeup at a time, its checks passing at once, so
  // no tick falls due in the same alarm to clear it instead.
  it.effect("dropsTheIntentWithTheStepThatFailed", () => {
    const run = Run.new(new Fake(checkedAtOnce));
    const g = gate(run);
    g.knobs.always = 1;
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* untilMergeNotAsked(run);
        expect(g.calls.filter((c) => c === "merge")).toEqual([]);
        const lane = yield* run.savedLane("main");
        expect(Option.flatMap(lane, (l) => l.merging)).toEqual(Option.none());
      }),
    );
  });

  // The merge failed before GitHub was asked; a person merges the PR before the next tick. It is
  // their merge, not the queue's: it leaves merged outside, and is never said merged by the queue.
  it.effect("aPersonsMergeAfterAMergeNotAskedIsTheirs", () => {
    const run = Run.new(new Fake(checkedAtOnce));
    const g = gate(run);
    g.knobs.always = 1;
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* untilMergeNotAsked(run);
        expect(g.calls.filter((c) => c === "merge")).toEqual([]);
        run.gh.state.pr(1).state = "MERGED";
        run.gh.state.mergeCommits.set(1 as never, "their-merge");
        const now = yield* Clock.currentTimeMillis;
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (t) => t >= now + 2 * MIN),
          50,
        );
        expect(yield* run.kinds(1)).not.toContain("merged");
        expect(yield* run.kinds(1)).toContain("merged-outside");
        expect(run.commentsOn(1).some((c) => c.startsWith("Merged as "))).toBe(false);
      }),
    );
  });

  // A stack's merge waited once at its layers' heads; the layer below moves before the next ask,
  // its top the same, and the gate's rows are of its new head: those are other heads, and the
  // merge waits for them once more rather than fail. Its intent is one stored before a stack's
  // kept its layers' heads, which a moved layer below would withhold.
  it.effect("waitsAgainWhenALowerLayerMovedUnderTheSameTop", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        s.mergeFails = Option.some("before");
        s.linearStacks = true;
        // The layer below moves along commits its top already has.
        s.parents.set("pr-1-r1", "pr-1-moved");
      }),
    );
    run.repoStore = intentsStoredBefore;
    const g = gate(run);
    // The job's merge asks the gate afresh: its rows wait once, at the layers' first heads.
    g.knobs.freshAt = 4;
    const record = run.onCall;
    let moved = false;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        record?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          // GitHub's 502 at the merge leaves its intent for the tick: before the tick asks again,
          // the layer below moves along commits its top already has.
          if (name === "merge" && !moved) {
            moved = true;
            run.gh.state.push(1 as never, "pr-1-moved");
          }
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 15);
        expect(moved).toBe(true);
        expect(run.merged()).toEqual([1, 2]);
        expect(starts(run)).toBe(1);
        expect(yield* (yield* QueueStore).failingSince("main", 10 as never)).toEqual(Option.none());
      }),
    );
  });

  // Asked of GitHub, or refused by its screening, the merge waited for nothing more: no mark
  // of its wait is left to fail a later wait at the same heads.
  it.effect("clearsTheWaitOnceGitHubIsAsked", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    g.knobs.freshAt = 3;
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(run.merged()).toEqual([1]);
        expect(g.written.length).toBeGreaterThan(0);
        expect(yield* waited(1)).toBe("");
      }),
    );
  });

  it.effect("clearsTheWaitWhenTheScreeningRefuses", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    g.knobs.freshAt = 3;
    let asks = 0;
    atTheScreening(run, () => {
      asks += 1;
      // The ask after the wait: the PR is a draft now.
      if (asks === 2) run.gh.state.pr(1 as never).isDraft = true;
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(asks).toBeGreaterThanOrEqual(2);
        expect(yield* run.kinds(1)).toContain("merge-withheld");
        expect(yield* waited(1)).toBe("");
      }),
    );
  });

  // Two trunks' merges, each with a gate that writes rows at every ask: each waits once at its
  // heads, then fails, and is ejected; neither's wait lets the other wait again.
  it.effect("boundsEachTrunksWaitOnItsOwn", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [main, release]\n");
        s.addPr(1);
        s.addPr(2);
        s.retarget(2, "release");
      }),
    );
    run.rebase.maxRebases = 200;
    const g = gate(run);
    g.knobs.always = true;
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, Duration.toMinutes(Loop.JOB_ERRORS_FOR) + 15);
        expect(yield* run.kinds(1)).toContain("ejected");
        expect(yield* run.kinds(2)).toContain("ejected");
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // A resumed merge the screening refuses, its PR closed since the tick's read: the tick stops
  // there, and the next runs at once, on the test's clock, and lets the PR go.
  it.effect("letsGoAResumedMergeTheScreeningRefusedAtOnce", () => {
    const run = Run.new(new Fake(PATHS.resumed));
    gate(run);
    let merges = 0;
    let closedAt = -1;
    const record = run.onCall;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        record?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          if (name === "merge") merges += 1;
          // The tick's resumed ask reads the PR: closed since the tick's read.
          if (name === "pullRequest" && merges === 1 && closedAt < 0) {
            closedAt = run.gh.state.clock?.currentTimeMillisUnsafe() ?? 0;
            run.gh.state.pr(1 as never).state = "CLOSED";
          }
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(closedAt).toBeGreaterThan(0);
        const left = (yield* Effect.flatMap(RepoStore, (st) =>
          st.events(Option.some(1 as never), 100),
        ))
          .filter((e) => e.kind === "left" || e.kind === "dequeued")
          .map((e) => Date.parse(e.at));
        expect(left).toEqual([closedAt]);
      }),
    );
  });

  // A resumed merge the screening refuses, its PR made a draft since the tick's read, which still
  // shows it ready: the tick leaves the unit as it is and ends there. Until the next tick reads
  // again, nothing acts on the older read: the gate is not asked of the PR, and no job starts.
  it.effect("aResumedMergeTheScreeningFindsADraftEndsItsTick", () => {
    const run = Run.new(new Fake(PATHS.resumed));
    const g = gate(run);
    let merges = 0;
    // From the draft to the next tick's read: the gate's asks, and the jobs started.
    let window: { asks: number; starts: number } | undefined;
    let closed = false;
    const record = run.onCall;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        record?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          if (name === "merge") merges += 1;
          if (window !== undefined && !closed) {
            if (name === "snapshot") {
              closed = true;
              window = { ...window, asks: g.asked.length - window.asks };
            } else if (name === "sandbox.start") window = { ...window, starts: window.starts + 1 };
          }
          // The tick's resumed ask reads the PR: a draft since the tick's read.
          if (name === "pullRequest" && merges === 1 && window === undefined) {
            window = { asks: g.asked.length, starts: 0 };
            run.gh.state.pr(1 as never).isDraft = true;
          }
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(closed, "a tick read the repo after the draft").toBe(true);
        expect(window).toEqual({ asks: 0, starts: 0 });
      }),
    );
  });

  // A merge that waited once for the gate's rows; GitHub then refuses its method, and the ask
  // again with the other method finds the gate with rows to commit again. That ask is a new wait,
  // GitHub having been asked since the last: it waits once more, and merges. Never failed for the
  // wait before.
  it.effect("waitsAgainWhereTheAskAfterAMethodRefusedFindsRows", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.checks = new Map([["ci", "Passed"]]);
        s.behind.push("pr-1-v0");
      }),
    );
    const g = gate(run);
    // The merge's first ask waits for its rows.
    g.knobs.freshAt = 3;
    const record = run.onCall;
    let retried = -1;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        record?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          // As the merge is asked after the wait: GitHub refuses its method, and the gate has rows
          // again at the ask with the other method, the next it is asked.
          if (name === "merge" && retried < 0) {
            run.gh.state.repoMergeMethods = Option.some(["squash"]);
            retried = g.asked.length + 1;
            g.knobs.freshAlso = [retried];
          }
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.alarms(() => run.merged().includes(1), 500);
        expect(g.written).toContain("ask 3 at main");
        expect(retried).toBeGreaterThan(3);
        expect(g.written).toContain(`ask ${retried} at main`);
        expect(yield* (yield* QueueStore).failingSince("main", 1 as never)).toEqual(Option.none());
      }),
    );
  });

  // A merge the tick resumes after GitHub failed its ask (having waited for rows there first, or
  // not), and one it then asked that GitHub keeps pending (a resume run), each refused its method
  // as it is asked: the ask with the other method finds the gate's rows. It waits for them, keeping
  // that wait with its intent at its heads, and then merges. It never fails as a wait of before.
  it.effect.each(["resumedByTheTick", "resumedByTheTickAfterAWait", "aResumeRun"] as const)(
    "waitsOnceAtTheMethodRetryOfAMerge: %s",
    (path) => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          if (path === "aResumeRun") s.mergePending = 2;
        }),
      );
      const g = gate(run);
      // Its first ask, the job's, waits once for its own rows.
      g.knobs.freshAt = 3;
      const record = run.onCall;
      let merges = 0;
      let polls = 0;
      let retried = -1;
      const refuseTheMethod = () => {
        run.gh.state.repoMergeMethods = Option.some(["squash"]);
        retried = g.asked.length + 1;
        g.knobs.freshAlso = [retried];
      };
      run.onCall = (n, name, args) =>
        Effect.andThen(
          record?.(n, name, args) ?? Effect.void,
          Effect.sync(() => {
            if (name === "merge") {
              merges += 1;
              // The job's ask fails: the tick resumes the merge.
              if (merges === 1) {
                run.gh.state.failNext.push("merge");
                // The tick's first ask waits for rows of its own, its wait kept with the intent.
                if (path === "resumedByTheTickAfterAWait") g.knobs.freshAlso = [g.asked.length + 1];
              } else if (merges === 2 && path !== "aResumeRun") refuseTheMethod();
            }
            if (name === "mergeStatus" && path === "aResumeRun") {
              polls += 1;
              if (polls === 1) {
                run.gh.state.failNext.push("mergeStatus");
                refuseTheMethod();
              }
            }
          }),
        );
      return against(
        run,
        Effect.gen(function* () {
          const q = yield* Queue;
          yield* wake;
          let checked = false;
          for (let i = 0; i < 400 && !run.merged().includes(1 as never); i++) {
            yield* run.results(q);
            const stepped = yield* Effect.exit(q.step());
            if (!checked && retried > 0 && g.asked.length >= retried) {
              checked = true;
              // The step that asked with the other method waited: it did not fail, and its wait
              // is the intent's, at the merge's heads.
              expect(Exit.isSuccess(stepped)).toBe(true);
              expect(yield* waited(1)).not.toBe("");
              const lane = yield* (yield* RepoStore).loadLane("main");
              expect(Option.isSome(lane.merging)).toBe(true);
            }
            const next = yield* q.nextAlarm;
            if (Option.isSome(next)) yield* TestClock.setTime(next.value);
            else yield* TestClock.adjust(MIN);
          }
          expect(checked).toBe(true);
          expect(g.written).toContain(`ask ${retried} at main`);
          expect(run.merged()).toEqual([1]);
        }),
      );
    },
  );

  // Two units in two trunks, the gate writing rows at every ask, their asks interleaving: each
  // unit's wait is its own, so neither's mark lets the other wait again. A wait let again would
  // ask again at once, without end: no trunk is asked more than a few times at one instant.
  it.effect("waitsOnceForEachOfTwoUnitsWhoseWaitsInterleave", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [main, release]\n");
        s.addPr(1);
        s.addPr(2);
        s.retarget(2, "release");
      }),
    );
    run.rebase.maxRebases = 50;
    const g = gate(run);
    g.knobs.always = true;
    /** How many times each trunk was asked at each instant. */
    const atOnce = () => {
      const counts = new Map<string, number>();
      for (const a of g.asked)
        counts.set(`${a.trunk}@${a.at}`, (counts.get(`${a.trunk}@${a.at}`) ?? 0) + 1);
      return Math.max(0, ...counts.values());
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (t) => t >= 10 * MIN || atOnce() > 20),
          2_000,
        );
        const trunks = new Set(g.asked.map((a) => a.trunk));
        expect(trunks).toEqual(new Set(["main", "release"]));
        // Their asks interleave: a trunk's asks come between the other's at one instant.
        const order = g.asked.filter((a) => a.at === g.asked[2]?.at).map((a) => a.trunk);
        expect(
          order.some(
            (t, i) =>
              i > 0 && t !== order[i - 1] && order.slice(i + 1).includes(order[i - 1] as string),
          ),
        ).toBe(true);
        expect(atOnce()).toBeGreaterThan(0);
        expect(atOnce()).toBeLessThanOrEqual(10);
      }),
    );
  });

  // A resumed merge whose ask waits for the review's rows: the next tick asks again at once.
  it.effect("asksAgainAtOnceAfterAResumedMergeWaited", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.mergePending = 2;
      }),
    );
    const g = gate(run);
    const record = run.onCall;
    let polls = 0;
    let waitedAt = -1;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        record?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          if (name !== "mergeStatus") return;
          polls += 1;
          if (polls === 1) {
            run.gh.state.failNext.push("mergeStatus");
            run.gh.state.repoMergeMethods = Option.some(["squash"]);
            g.knobs.freshAt = g.asked.length + 1;
            waitedAt = g.knobs.freshAt;
          }
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 20);
        expect(run.merged()).toEqual([1]);
        const asks = g.asked.map((a) => a.at);
        const at = asks[waitedAt - 1] ?? -1;
        const next = asks[waitedAt] ?? -1;
        expect(at).toBeGreaterThanOrEqual(0);
        expect(next - at).toBeLessThan(Duration.toMillis(Duration.seconds(30)));
      }),
    );
  });

  // A resumed merge's ask after the method's refusal, at heads it already waited at: the resume
  // run fails it before GitHub is asked, its intent with it, and the job's failures eject it.
  it.effect("ejectsAResumedMergeWhoseReviewKeepsWritingRows", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.mergePending = 2;
      }),
    );
    run.rebase.maxRebases = 200;
    const g = gate(run);
    // The job's merge waits once for the rows of its own ask.
    g.knobs.freshAt = 3;
    const record = run.onCall;
    let polls = 0;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        record?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          if (name !== "mergeStatus") return;
          polls += 1;
          if (polls === 1) {
            run.gh.state.failNext.push("mergeStatus");
            run.gh.state.repoMergeMethods = Option.some(["squash"]);
            g.knobs.always = 1;
          }
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, Duration.toMinutes(Loop.JOB_ERRORS_FOR) + 20);
        expect(polls).toBeGreaterThan(0);
        expect(yield* run.kinds(1)).toContain("ejected");
        const lane = yield* run.savedLane("main");
        expect(Option.flatMap(lane, (l) => l.merging)).toEqual(Option.none());
      }),
    );
  });
});

describe("a PR the sync ends after the gate let it through", () => {
  // A fork, behind, whose fork is gone: the sync ejects it after the gate's ask. GitHub is shown
  // nothing of it.
  it.effect("showsGitHubNothingOfAForkTheSyncEjects", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addForkPr(1);
        s.required = ["ci"];
        s.strict = true;
        s.behind.push("pr-1-v0");
        s.pr(1 as never).headRepository = Option.none();
      }),
    );
    run.config = { ...run.config, webhooks: true };
    const g = gate(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 10);
        expect(yield* run.kinds(1)).toContain("ejected");
        expect(g.asked.length).toBeGreaterThan(0);
        expect(g.shown).toEqual([]);
      }),
    );
  });
});

/**
 * Generated: a merge that waits for the gate's rows, then leaves that wait by each way it can, and
 * comes back at the same head to a gate that has rows to commit again. Its wait's heads went with
 * the wait: it waits once more, its rows commit, and it merges. Never failed as a merge whose rows
 * the gate kept writing at the heads it had waited at. The object restarting between the steps
 * is no leaving: the wait goes on, and the merge with it.
 */
describe("a merge that leaves its wait for the gate's rows, generated", () => {
  /** The heads the merge waits at, as its run's wait or its intent keeps them; "" outside one. */
  const waitedAt = Effect.gen(function* () {
    const run = yield* (yield* QueueStore).run("main");
    const lane = yield* (yield* RepoStore).loadLane("main");
    const ofRun = Option.flatMap(run, (r) => {
      const w = (r as { waiting?: { kind: string; waited?: string } }).waiting;
      return Option.fromUndefinedOr(w?.kind === "mergeAsk" ? w.waited : undefined);
    });
    const ofIntent = Option.flatMap(lane.merging, (m) => Option.fromUndefinedOr(m.waited));
    return Option.getOrElse(
      Option.orElse(ofRun, () => ofIntent),
      () => "",
    );
  });
  const idle = Effect.gen(function* () {
    const run = yield* (yield* QueueStore).run("main");
    return Option.isNone(run) && (yield* waitedAt) === "";
  });
  const pr = (run: Run) => run.gh.state.pr(1 as never);
  /** One step at a time, the test's clock moved to each wakeup, until `done`: none passes unseen. */
  const stepUntil = (run: Run, done: Effect.Effect<boolean, unknown, Env>, limit = 200) =>
    Effect.gen(function* () {
      const q = yield* Queue;
      for (let i = 0; i < limit; i++) {
        if (yield* done) return true;
        yield* run.results(q);
        yield* Effect.result(q.step());
        if (yield* done) return true;
        const next = yield* q.nextAlarm;
        if (Option.isSome(next)) yield* TestClock.setTime(next.value);
        else yield* TestClock.adjust(MIN);
      }
      return false;
    });
  const exits: Record<
    string,
    { leave: (run: Run) => void; back: (run: Run) => void; restarts?: true }
  > = {
    unlabelled: {
      leave: (run) => {
        pr(run).labels = [];
      },
      back: (run) => {
        pr(run).labels = ["mergeloop"];
      },
    },
    drafted: {
      leave: (run) => {
        pr(run).isDraft = true;
      },
      back: (run) => {
        pr(run).isDraft = false;
      },
    },
    pushedAndBack: {
      leave: (run) => {
        run.gh.state.push(1 as never, "pr-1-elsewhere");
        pr(run).labels = [];
      },
      back: (run) => {
        run.gh.state.push(1 as never, "pr-1-v0");
        pr(run).labels = ["mergeloop"];
      },
    },
    ejected: {
      // GitHub refuses the merge as the wait ends, and the rebase after it conflicts: ejected.
      leave: (run) => {
        run.gh.state.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
        run.rebase.fail = "conflict";
      },
      back: (run) => {
        run.gh.state.checksOn.set("pr-1-v0", new Map([["ci", "Passed"]]));
        run.rebase.fail = undefined;
        pr(run).labels = ["mergeloop"];
      },
    },
    restarted: {
      leave: (run) => {
        run.fault = { at: run.calls + 1, when: "before" };
      },
      back: () => {},
      restarts: true,
    },
  };
  it.effect.each(Object.keys(exits))("waits once more and merges after it left by: %s", (name) => {
    const exit = exits[name] as (typeof exits)[string];
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        // Merged as it is, at its own head: every run of it asks at the same heads.
        s.required = ["ci"];
        s.checks = new Map([["ci", "Passed"]]);
        s.behind.push("pr-1-v0");
      }),
    );
    const g = gate(run);
    // The sync's ask, the merging step's, then the merge's own: rows to commit at the merge's.
    g.knobs.freshAt = 3;
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        expect(
          yield* stepUntil(
            run,
            Effect.map(waitedAt, (w) => w !== ""),
          ),
        ).toBe(true);
        expect(yield* waitedAt).toBe("1@pr-1-v0");
        exit.leave(run);
        let second = g.asked.length;
        if (exit.restarts === undefined) {
          expect(yield* stepUntil(run, idle)).toBe(true);
          expect(run.merged()).toEqual([]);
          if (name === "ejected") expect(yield* run.kinds(1)).toContain("ejected");
          exit.back(run);
          // Back, the merge's own ask, three on, has rows to commit again.
          second = g.asked.length + 3;
          g.knobs.freshAt = second;
          yield* wake;
          expect(
            yield* stepUntil(
              run,
              Effect.map(waitedAt, (w) => w === "1@pr-1-v0"),
            ),
          ).toBe(true);
        }
        // A restart is the harness's to replay: its alarms carry the step through the eviction.
        if (exit.restarts) yield* run.alarms(() => run.merged().includes(1), 500);
        else
          expect(
            yield* stepUntil(
              run,
              Effect.sync(() => run.merged().includes(1)),
            ),
          ).toBe(true);
        expect(run.merged()).toEqual([1]);
        if (exit.restarts === undefined) expect(g.written).toContain(`ask ${second} at main`);
        expect(yield* (yield* QueueStore).failingSince("main", 1 as never)).toEqual(Option.none());
      }),
    );
  });
});

/**
 * Generated: a fork the sync ejects after the gate let it through, for each reason it can be
 * ejected then (its fork gone, a fork an organization owns, a change to its workflows); its own
 * decision fresh, with rows to commit, or kept from before; another PR in the step holding rows
 * of its own, or none; and each way the sync lets it go: ejected by the tick, its ejection's labels
 * refused (left for the next tick, which tries again), or left to the tick by a job's own sync. GitHub is
 * shown nothing of the fork in any of them: a unit the sync does not take in is shown nothing of
 * its review in that step.
 */
describe("a fork the sync ejects after the gate let it through, generated", () => {
  const reasons = {
    forkGone: (s: State) => {
      s.pr(1 as never).headRepository = Option.none();
    },
    organizationFork: (s: State) => {
      s.pr(1 as never).headRepository = Option.some({
        nameWithOwner: "acme/r",
        owner: { kind: "Organization" },
      });
    },
    workflowChanges: (s: State) => {
      s.changeWorkflows.push(1 as never);
    },
  } as const;
  const ways = ["ejected", "labelsRefused", "leftToTheTick"] as const;
  const cases = (Object.keys(reasons) as Array<keyof typeof reasons>).flatMap((reason) =>
    [true, false].flatMap((fresh) =>
      [true, false].flatMap((another) => ways.map((way) => ({ reason, fresh, another, way }))),
    ),
  );
  it.effect.each(cases)(
    "shows GitHub nothing of it ($reason, its decision fresh: $fresh, another PR's rows: $another, $way)",
    ({ reason, fresh, another, way }) => {
      const run = Run.new(
        new Fake((s) => {
          s.addForkPr(1);
          s.required = ["ci"];
          s.strict = true;
          s.behind.push("pr-1-v0");
          reasons[reason](s);
          if (another || way === "leftToTheTick") s.addPr(2);
          // PR 2's job waits on its checks: its steps sync the lane, as no tick does between.
          if (way === "leftToTheTick") s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
          if (way === "labelsRefused") s.refusingLabelsOn.push(1 as never);
        }),
      );
      run.config = { ...run.config, webhooks: true };
      const g = gate(run);
      g.approving.on = true;
      if (!fresh) g.kept.add("1@pr-1-v0");
      return against(
        run,
        Effect.gen(function* () {
          if (way === "leftToTheTick") {
            // PR 2's job starts first; PR 1 is queued while it runs, and only its steps sync.
            yield* (yield* Queue).wake;
            yield* run.alarms(
              () => run.commentsOn(2 as never).some((c) => c.includes("Waiting for checks")),
              200,
            );
            yield* run.labeled(1, "pr-1-v0");
            const q = yield* Queue;
            for (let i = 0; i < 6; i++) {
              yield* TestClock.adjust(MIN);
              yield* run.results(q);
              yield* Effect.result(q.step([Loop.TICK]));
            }
            expect(g.asked.some((a) => a.heads.some(([n]) => n === 1))).toBe(true);
            expect(g.shown.filter((x) => x.pr === 1)).toEqual([]);
            return;
          }
          yield* run.labeled(1, "pr-1-v0");
          yield* until(run, 10);
          if (way !== "labelsRefused") expect(yield* run.kinds(1)).toContain("ejected");
          expect(g.asked.some((a) => a.heads.some(([n]) => n === 1))).toBe(true);
          if (another) expect(g.written.length).toBeGreaterThan(0);
          expect(g.shown.filter((x) => x.pr === 1)).toEqual([]);
        }),
      );
    },
  );
});

describe("a merge whose review is decided anew in its own step", () => {
  // A review GitHub requires, read by the screening, while the gate's rows wait on the commit:
  // the approval that lifts it comes with the commit, so the merge waits for it, never withheld.
  it.effect("waitsForTheApprovalThatLiftsAReviewGitHubRequires", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    g.approving.on = true;
    // The merge step's first ask: the sync's, the merge intent's, then the merge's.
    g.knobs.freshAt = 3;
    atTheScreening(run, () => {
      run.gh.state.pr(1 as never).reviewDecision = Option.some("REVIEW_REQUIRED");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10);
        expect(yield* run.kinds(1)).not.toContain("merge-withheld");
        expect(run.merged()).toEqual([1]);
        expect(starts(run)).toBe(1);
      }),
    );
  });

  // A pending merge GitHub refuses for its method, asked again while the gate's rows wait: the
  // intent stands for the next tick, and no second job is started.
  it.effect("keepsAResumedMergesIntentWhileItsReviewCommits", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.mergePending = 2;
      }),
    );
    const g = gate(run);
    const record = run.onCall;
    let polls = 0;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        record?.(n, name, args) ?? Effect.void,
        Effect.sync(() => {
          if (name !== "mergeStatus") return;
          polls += 1;
          if (polls === 1) {
            // The poll fails: the pending merge passes to a resume run.
            run.gh.state.failNext.push("mergeStatus");
            // GitHub then refuses the method, and the ask again decides the review anew.
            run.gh.state.repoMergeMethods = Option.some(["squash"]);
            g.knobs.freshAt = g.asked.length + 1;
          }
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 20);
        expect(polls).toBeGreaterThan(1);
        expect(run.merged()).toEqual([1]);
        expect(starts(run)).toBe(1);
      }),
    );
  });
});
