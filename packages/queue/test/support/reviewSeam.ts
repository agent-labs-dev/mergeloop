// The review gate's recording fake and the generated orderings of its decisions with GitHub's
// changes, for `reviewSeam.test.ts` and its sweep.
import { describe, expect, it } from "@effect/vitest";
import type { Hold } from "@mergeloop/core";
import { GitHubRateLimited } from "@mergeloop/github";
import { type GateStep, Queue, ReviewUnavailable } from "@mergeloop/queue";
import { QueueStore, type RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./FakeGitHub.ts";
import { type Env, Run } from "./Run.ts";

export const MIN = 60_000;
export const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) =>
  Effect.provide(body, run.layer);
export const wake = Effect.flatMap(Queue, (q) => q.wake);
export const until = (run: Run, minutes: number) =>
  run.alarms(
    Effect.map(Clock.currentTimeMillis, (t) => t >= minutes * MIN),
    5_000,
  );

/**
 * A review gate as the real one keeps its rows: it decides a PR's head once, writing a row and an
 * event for it through the step (`written`, once the step commits; in the repo's store once
 * `rows.store` is set), and a head whose row is kept needs none. What it lets through is shown on
 * GitHub (`after`, with the PR's state as GitHub then shows it) as the real one's is: after the
 * step commits, or by the step itself before a merge's last read. It records what it is asked, in one sequence
 * with every GitHub call. `down` makes it unable to read its reviews; `limited` meets GitHub's
 * rate limit as it asks, `rows.limited` as it writes after the commit.
 */
export const gate = (run: Run) => {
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
  /** What it decided in each step, by its own key: a step's second ask decides nothing again. */
  const memo = new WeakMap<GateStep, Set<string>>();
  const decidedIn = (step: GateStep) => {
    const own = memo.get(step) ?? new Set<string>();
    memo.set(step, own);
    return own;
  };
  /** The ask at which it decides every head anew, as when the review was turned on just then. */
  const knobs: { freshAt: number; freshAlso: Array<number>; always: boolean | number } = {
    freshAt: 0,
    freshAlso: [],
    always: false,
  };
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
                ((!kept.has(key) || n === knobs.freshAt || knobs.freshAlso.includes(n)) &&
                  !decidedIn(step).has(key)),
            );
          latest.step = step;
          if (fresh.length > 0) unmade.rows.add(step);
          for (const [pr, key] of fresh) {
            step.decide(pr as never, key);
            decidedIn(step).add(key);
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
            // As the gate does: what it lets through is shown after the step commits, or before
            // the merge's last read by the step itself, where its rows are committed already.
            unmade.after.add(step);
            step.afterCommit(
              prs as never,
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
    kept,
    hold: (f: (n: number) => Option.Option<Hold.Hold>) => {
      holds = f;
    },
  };
};

export const starts = (run: Run) => run.gh.log.filter(([name]) => name === "sandbox.start").length;

/** Behind a trunk that wants it up to date: its merge takes a rebase job. */
export const behind = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.strict = true;
  s.behind.push("pr-1-v0");
};

/** What changes on GitHub, at a read of the PR. */
export type Change =
  | "none"
  | "closed"
  | "unlabelled"
  | "retargeted"
  | "pushed"
  | "drafted"
  | "changesAsked"
  | "reviewRequired";

export const change = (run: Run, what: Change) => {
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
export const refused = (run: Run) => {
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
export const PATHS = {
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
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * The orderings below, each at every read of the PR and every ask of the gate, or at a `sample`
 * of them.
 */
export const orderings = (sample: boolean) => {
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
            const reads = what === "none" ? [0] : sample ? [1, 15] : range(1, 20);
            const asks = sample ? [1, 4] : range(1, 6);
            const runs = reads.flatMap((at) => asks.map((fresh) => [at, fresh]));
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
                read: () => Effect.succeed({ held: new Map(), marks: new Map() }),
                hold: () => Effect.succeedNone,
                conflicted: () => Effect.void,
                beside: () => Effect.succeed(false),
                takesAgentWork: (_, n) =>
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
};

/** PR 1, with a required check that passes at once: its job reaches its merge off the poll. */
export const checkedAtOnce = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
};

/**
 * Steps the queue one wakeup at a time, moving the clock to the next alarm when nothing is due,
 * until PR 1's merge has failed before GitHub was asked: its failure is counted.
 */
export const untilMergeNotAsked = (run: Run) =>
  Effect.gen(function* () {
    const q = yield* Queue;
    const qs = yield* QueueStore;
    const failing = Effect.map(qs.failingSince("main", 1 as never), Option.isSome);
    for (let i = 0; i < 200 && !(yield* failing); i++) {
      yield* run.results(q);
      // The failing step's own failure: `laneFailed` committed what it leaves.
      const stepped = yield* Effect.result(q.step());
      if (stepped._tag === "Success" && Option.isNone(stepped.success)) {
        const next = yield* q.nextAlarm;
        if (Option.isNone(next)) break;
        yield* TestClock.setTime(next.value);
      }
    }
    expect(yield* failing, "the merge failed before GitHub was asked").toBe(true);
  });
