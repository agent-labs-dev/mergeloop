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
import type { Hold } from "@mergeloop/core";
import { GitHubRateLimited } from "@mergeloop/github";
import {
  BillingUnavailable,
  type GateStep,
  Loop,
  NotPorted,
  Queue,
  ReviewUnavailable,
} from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const MIN = 60_000;
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
const wake = Effect.flatMap(Queue, (q) => q.wake);
const until = (run: Run, minutes: number) =>
  run.alarms(
    Effect.map(Clock.currentTimeMillis, (t) => t >= minutes * MIN),
    5_000,
  );

/**
 * A review gate as the real one keeps its rows: it decides a PR's head once, writing a row and an
 * event for it through the step (`written`, once the step commits; in the repo's store once
 * `rows.store` is set), and a head whose row is kept needs none. What it lets through is shown on
 * GitHub (`after`, with the PR's state as GitHub then shows it): at once where its rows are
 * kept, after the commit where they are yet to be. It records what it is asked, in one sequence
 * with every GitHub call. `down` makes it unable to read its reviews; `limited` meets GitHub's
 * rate limit as it asks, `rows.limited` as it writes after the commit.
 */
const gate = (run: Run) => {
  const calls: Array<string> = [];
  const asked: Array<{
    trunk: string;
    stacked: boolean;
    heads: ReadonlyArray<readonly [number, string]>;
    layers: ReadonlyArray<number>;
    step: GateStep;
    /** When it was asked, by the test's clock. */
    at: number;
  }> = [];
  const written: Array<string> = [];
  const after: Array<string> = [];
  /** Each approval GitHub was shown: the PR, and how GitHub showed it then. */
  const shown: Array<{
    pr: number;
    state: string;
    labelled: boolean;
    base: string;
    merged: boolean;
  }> = [];
  /** The heads whose rows are kept. */
  const kept = new Set<string>();
  const rows: { store: RepoStore["Service"] | undefined; limited: boolean } = {
    store: undefined,
    limited: false,
  };
  const failure = { down: false, limited: false, until: 0 };
  /** Whether it approves on GitHub as it answers, as the gate does with what is committed. */
  const approving = { on: false };
  /** The ask at which it decides every head anew, as when the review was turned on just then. */
  const knobs: { freshAt: number; always: boolean | number } = { freshAt: 0, always: false };
  /** The steps holding rows, or writes for after the commit, it has yet to see made. */
  const unmade = { rows: new Set<GateStep>(), after: new Set<GateStep>() };
  /** The step of its latest ask. */
  const latest: { step: GateStep | undefined } = { step: undefined };
  const limit = () => new GitHubRateLimited({ until: DateTime.makeUnsafe(failure.until) });
  let n = 0;
  let holds: (n: number) => Option.Option<Hold.Hold> = () => Option.none();
  const show = (prs: ReadonlyArray<number>) => {
    for (const pr of prs) {
      const read = run.gh.state.pr(pr as never);
      shown.push({
        pr,
        state: read.state,
        labelled: read.labels.includes("mergeloop"),
        base: read.baseRefName,
        merged: run.gh.state.merged.includes(pr as never),
      });
      if (approving.on && Option.contains(read.reviewDecision, "REVIEW_REQUIRED")) {
        read.reviewDecision = Option.some("APPROVED");
      }
    }
  };
  run.onCall = (_, name) => Effect.sync(() => void calls.push(name));
  run.review = {
    hold: (_, stacked, heads, trunk, step, layers) =>
      Effect.suspend(
        (): Effect.Effect<Option.Option<Hold.Hold>, ReviewUnavailable | GitHubRateLimited> => {
          if (failure.down) return Effect.fail(new ReviewUnavailable({ reason: "down" }));
          if (failure.limited) return Effect.fail(limit());
          n += 1;
          const ask = `ask ${n} at ${trunk}`;
          const fresh = heads
            .map(([pr, h]) => [pr, `${pr}@${h}`] as const)
            .filter(
              ([pr, key]) =>
                knobs.always === true ||
                knobs.always === pr ||
                ((!kept.has(key) || n === knobs.freshAt) && !step.decided.has(key)),
            );
          latest.step = step;
          if (fresh.length > 0) unmade.rows.add(step);
          for (const [pr, key] of fresh) {
            step.decide(pr as never, key);
            step.decided.set(key, true);
            step.record(pr, "review-noted", ask);
            const store = rows.store;
            step.writeRows(
              pr as never,
              Effect.andThen(
                store === undefined ? Effect.void : store.setMeta(`review-row:${key}`, ask),
                Effect.sync(() => {
                  kept.add(key);
                  written.push(ask);
                  unmade.rows.delete(step);
                }),
              ),
            );
          }
          asked.push({
            trunk,
            stacked,
            heads: heads.map(([pr, h]) => [pr, h] as const),
            layers: layers.map((l) => l.number),
            step,
            at: run.gh.state.clock?.currentTimeMillisUnsafe() ?? 0,
          });
          const held = Option.firstSomeOf(heads.map(([pr]) => holds(pr)));
          calls.push(Option.isSome(held) ? "review.hold:held" : "review.hold");
          if (Option.isNone(held)) {
            const prs = heads.map(([pr]) => pr as number);
            if (step.rowsPending()) {
              unmade.after.add(step);
              step.afterCommit(
                prs as never,
                `pass:${heads.map(([pr, h]) => `${pr}@${h}`).join()}`,
                Effect.suspend(() => {
                  if (rows.limited) {
                    rows.limited = false;
                    calls.push("LIMITED");
                    return Effect.fail(limit());
                  }
                  after.push(ask);
                  unmade.after.delete(step);
                  show(prs);
                  return Effect.void;
                }),
              );
            } else {
              show(prs);
            }
          }
          return Effect.succeed(held);
        },
      ),
  };
  return {
    calls,
    asked,
    written,
    after,
    shown,
    rows,
    failure,
    approving,
    knobs,
    unmade,
    latest,
    hold: (f: (n: number) => Option.Option<Hold.Hold>) => {
      holds = f;
    },
  };
};

const starts = (run: Run) => run.gh.log.filter(([name]) => name === "sandbox.start").length;

/** Behind a trunk that wants it up to date: its merge takes a rebase job. */
const behind = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.strict = true;
  s.behind.push("pr-1-v0");
};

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
        expect(g.after.toSorted()).toEqual(g.written.toSorted());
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
    run.prep = { hold: () => Effect.succeedNone, takesAgentWork: () => Effect.succeed(true) };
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
        expect(g.calls.slice(merge - 5, merge + 1)).toEqual([
          "pullRequest",
          "branchSha",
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
        expect(g.after.toSorted()).toEqual(g.written.toSorted());
        expect(g.after.length).toBeLessThan(g.asked.length);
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

/** What changes on GitHub, at a read of the PR. */
type Change =
  | "none"
  | "closed"
  | "unlabelled"
  | "retargeted"
  | "pushed"
  | "drafted"
  | "changesAsked"
  | "reviewRequired";

const change = (run: Run, what: Change) => {
  const pr = run.gh.state.pr(1 as never);
  switch (what) {
    case "closed":
      pr.state = "CLOSED";
      break;
    case "unlabelled":
      pr.labels = pr.labels.filter((l) => l !== "mergeloop");
      break;
    case "retargeted":
      run.gh.state.retarget(1 as never, "production");
      break;
    case "pushed":
      run.gh.state.push(1 as never, "pr-1-author");
      break;
    case "drafted":
      pr.isDraft = true;
      break;
    case "reviewRequired":
      // GitHub requires a review: the gate's own approval is what lifts it.
      pr.reviewDecision = Option.some("REVIEW_REQUIRED");
      break;
    case "changesAsked":
      // A person asks for changes: a hold no approval of the gate's lifts.
      pr.reviewDecision = Option.some("CHANGES_REQUESTED");
      break;
    case "none":
      break;
  }
};

/** Whether a read of PR 1 now shows what refuses its merge outright. */
const refused = (run: Run) => {
  const pr = run.gh.state.pr(1 as never);
  return (
    pr.state !== "OPEN" ||
    !pr.labels.includes("mergeloop") ||
    pr.baseRefName !== "main" ||
    pr.isDraft ||
    Option.contains(pr.reviewDecision, "CHANGES_REQUESTED")
  );
};

/**
 * The paths a PR takes to its merge: as it is; through a rebase job; and a merge GitHub answers
 * with a 502 once, which the next tick resumes.
 */
const PATHS = {
  plain: (s: State) => s.addPr(1),
  rebased: behind,
  resumed: (s: State) => {
    s.addPr(1);
    s.mergeFails = Option.some("before");
  },
} as const;

/**
 * Generated orderings of the gate's decisions with GitHub's changes: every change, at each of
 * the PR's first reads, on every path, with the gate deciding anew at a different ask in each,
 * so it holds rows yet to commit wherever a merge could follow. In every one:
 *
 * 1. No merge is asked in a step that holds rows of the gate's yet to commit, or writes for after
 *    its commit: a merge reads only what is committed, and what GitHub was shown of it.
 * 2. Nothing the gate shows GitHub is of a PR closed, unlabelled, retargeted or merged.
 * 3. After a read in a step shows the PR refused, nothing later in that step asks the gate of it.
 */
describe("generated orderings of the gate's decisions with GitHub's changes", () => {
  for (const [path, setup] of Object.entries(PATHS)) {
    for (const what of [
      "none",
      "closed",
      "unlabelled",
      "retargeted",
      "pushed",
      "drafted",
      "changesAsked",
      "reviewRequired",
    ] as const) {
      it.effect(`holdsItsThreePropertiesOn${path}With${what}`, () =>
        Effect.gen(function* () {
          const reads = what === "none" ? [0] : Array.from({ length: 20 }, (_, i) => i + 1);
          const runs = reads.flatMap((at) => [1, 2, 3, 4, 5, 6].map((fresh) => [at, fresh]));
          let checked = 0;
          for (const [at, fresh] of runs) {
            const run = Run.new(new Fake(setup));
            const g = gate(run);
            g.knobs.freshAt = fresh ?? 0;
            g.approving.on = true;
            const violations: Array<string> = [];
            let seen = 0;
            let refusedAt = -1;
            const record = run.onCall;
            run.onCall = (n, name, args) =>
              Effect.andThen(
                record?.(n, name, args) ?? Effect.void,
                Effect.sync(() => {
                  if (name === "pullRequest") {
                    seen += 1;
                    if (seen === at) change(run, what);
                    if (refused(run)) refusedAt = run.committed;
                  }
                  if (name === "merge") {
                    const step = g.latest.step;
                    if (step?.rowsPending()) {
                      violations.push(
                        `read ${at}, fresh at ask ${fresh}: a merge in a step with rows`,
                      );
                    }
                    if (step !== undefined && g.unmade.rows.has(step)) {
                      violations.push(
                        `read ${at}, fresh at ask ${fresh}: a merge with rows yet to commit`,
                      );
                    }
                    if (step !== undefined && g.unmade.after.has(step)) {
                      violations.push(
                        `read ${at}, fresh at ask ${fresh}: a merge before GitHub was shown the review`,
                      );
                    }
                  }
                }),
              );
            // Job selection reads what the step read: never after its step saw the PR refused.
            run.prep = {
              hold: () => Effect.succeedNone,
              takesAgentWork: (n) =>
                Effect.sync(() => {
                  if (refusedAt === run.committed && n === 1) {
                    violations.push(
                      `read ${at}, fresh at ask ${fresh}: a job chosen for a PR its step saw refused`,
                    );
                  }
                  return false;
                }),
            };
            const hold = run.review?.hold;
            if (hold === undefined) throw new Error("no gate");
            run.review = {
              hold: (...args) =>
                Effect.suspend(() => {
                  if (refusedAt === run.committed && args[2].some(([pr]) => pr === 1)) {
                    violations.push(
                      `read ${at}, fresh at ask ${fresh}: the gate asked of a PR its step saw refused`,
                    );
                  }
                  return hold(...args);
                }),
            };
            yield* against(
              run,
              Effect.gen(function* () {
                // Thirty minutes from this run's start: the runs share the test's clock.
                const start = yield* Clock.currentTimeMillis;
                yield* wake;
                yield* run.alarms(
                  Effect.map(Clock.currentTimeMillis, (t) => t >= start + 30 * MIN),
                  5_000,
                );
              }),
            );
            for (const s of g.shown) {
              if (s.state !== "OPEN" || !s.labelled || s.base !== "main" || s.merged) {
                violations.push(
                  `read ${at}, fresh at ask ${fresh}: GitHub shown the review of ${JSON.stringify(s)}`,
                );
              }
            }
            // Nothing that refuses the merge: it merges, in the one job it started, and a review
            // GitHub requires, which the gate's approval lifts, never withholds it.
            if (what === "none" || what === "reviewRequired") {
              const kinds = yield* against(run, run.kinds(1));
              if (kinds.includes("merge-withheld")) {
                violations.push(`read ${at}, fresh at ask ${fresh}: the merge was withheld`);
              }
              // A review GitHub requires, read before the job's own ask of the gate, holds the job,
              // as the Rust's `Phase::Merging` checks `hold_reason` first: only then a second.
              if (what === "none" && starts(run) > 1) {
                violations.push(`read ${at}, fresh at ask ${fresh}: ${starts(run)} jobs started`);
              }
            }
            expect(violations).toEqual([]);
            if (what === "none" || what === "reviewRequired") expect(run.merged()).toEqual([1]);
            checked += 1;
          }
          expect(checked).toBe(runs.length);
        }),
      );
    }
  }
});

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
  const waited = (n: number) =>
    Effect.map(
      Effect.flatMap(RepoStore, (s) => s.meta(`merge_waited:${n}`)),
      (v) => Option.getOrElse(v, () => ""),
    );

  // The step that fails a merge before GitHub is asked drops its intent: the lane is left holding
  // nothing that only that step could clear.
  it.effect("dropsTheIntentWithTheStepThatFailed", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    g.knobs.always = 1;
    return against(
      run,
      Effect.gen(function* () {
        const failing = Effect.map(
          Effect.flatMap(QueueStore, (q) => q.failingSince("main", 1 as never)),
          Option.isSome,
        );
        yield* wake;
        yield* run.alarms(failing, 500);
        const lane = yield* run.savedLane("main");
        expect(Option.flatMap(lane, (l) => l.merging)).toEqual(Option.none());
      }),
    );
  });

  // A stack's merge waited once at its layers' heads; the layer below moves before the next ask,
  // its top the same, and the gate's rows are of its new head: those are other heads, and the
  // merge waits for them once more rather than fail.
  it.effect("waitsAgainWhenALowerLayerMovedUnderTheSameTop", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        s.mergeFails = Option.some("before");
      }),
    );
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
