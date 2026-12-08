// What the Rust never had to survive: a Durable Object evicted between any two awaits. Each
// scenario runs once whole, then once per GitHub or sandbox call with an eviction just before it,
// and once just after it, and must leave GitHub, the events, the exits and the lanes as the whole
// run did: no comment, label or merge twice, no event twice.
import { describe, expect, it } from "@effect/vitest";
import { Queue, WAKE } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { type Fault, Run } from "./support/Run.ts";

/** A scenario's run, as it starts. */
type Scenario = () => Run;

const scenarios: ReadonlyArray<readonly [string, Scenario]> = [
  [
    "twoPrsMergeOneAfterTheOther",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.addPr(2);
          s.commitMessages.set(1, ["feat: x\n\nFixes #9"]);
        }),
      ),
  ],
  [
    "aTrunkThatMovesOnceIsRebasedOntoAgain",
    () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      run.rebase.custom = (job, gh) => {
        const result = run.rebase.rebase(job, "resolve");
        if (run.rebase.rebases === 1) gh.state.trunk = "outside-1";
        return { result };
      };
      return run;
    },
  ],
  [
    "aFailedRequiredCheckEjects",
    () =>
      Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
          s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Failed");
        }),
      ),
  ],
  [
    "aLabelRemovedWhileTheRebaseRunsCancelsTheJob",
    () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      run.rebase.custom = (job, gh) => {
        const result = run.rebase.rebase(job, "resolve");
        gh.state.pr(1).labels = [];
        return { result };
      };
      return run;
    },
  ],
  [
    "aMergeGitHubFinishesLater",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.mergePending = 3;
        }),
      ),
  ],
  [
    "noChecksWaitTheGrace",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.checks.clear();
        }),
      ),
  ],
];

/** The comments as GitHub shows their history: the same body written again is no new comment. */
const collapse = (comments: ReadonlyArray<readonly [number, string]>) =>
  comments.filter(
    ([n, body], i) => i === 0 || comments[i - 1]?.[0] !== n || comments[i - 1]?.[1] !== body,
  );

/** What GitHub and the store hold once the scenario has run. */
const outcome = (run: Run) =>
  Effect.gen(function* () {
    const s = run.gh.state;
    const q = yield* QueueStore;
    return {
      trunk: s.trunk,
      branches: [...s.branches].sort(),
      merged: s.merged,
      merges: s.merges,
      prs: [...s.prs.values()].map((pr) => [
        pr.number,
        pr.state,
        pr.labels,
        pr.body,
        pr.headRefOid,
      ]),
      comments: collapse(s.comments),
      repoLabels: s.repoLabels,
      rebases: run.rebase.rebases,
      events: yield* run.events(),
      exits: yield* run.exits(),
      exitHeads: yield* run.exitHeads(),
      lane: yield* run.lane(),
      runs: yield* q.runs,
    };
  });

/** The scenario run to its end, as `fault` cuts it, if it does. */
const play = (scenario: Scenario, setUp: (run: Run) => void = () => {}) => {
  const run = scenario();
  setUp(run);
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.drain();
      return { run, outcome: yield* outcome(run) };
    }),
    run.layer,
  );
};

describe("crash safety", () => {
  for (const [name, scenario] of scenarios) {
    it.effect(`${name}: an eviction at each await changes nothing`, () =>
      Effect.gen(function* () {
        const whole = yield* play(scenario);
        const calls = whole.run.calls;
        expect(calls).toBeGreaterThan(0);
        for (const when of ["before", "after"] as const) {
          for (let at = 1; at <= calls; at++) {
            const fault: Fault = { at, when };
            const cut = yield* play(scenario, (run) => {
              run.fault = fault;
            });
            expect(cut.run.evictions, `${when} call ${at}`).toBe(1);
            expect(cut.outcome, `${when} call ${at}`).toEqual(whole.outcome);
          }
        }
      }),
    );
  }

  for (const [name, scenario] of scenarios) {
    it.effect(`${name}: a duplicate alarm changes nothing`, () =>
      Effect.gen(function* () {
        const whole = yield* play(scenario);
        const twice = yield* play(scenario, (run) => {
          run.duplicateAlarms = true;
        });
        expect(twice.outcome).toEqual(whole.outcome);
      }),
    );
  }

  it.effect("aWebhookWhileAStepWaitsOnGitHubIsNotLost", () =>
    Effect.gen(function* () {
      const [, scenario] = scenarios[0] ?? [];
      if (scenario === undefined) throw new Error("no scenario");
      const whole = yield* play(scenario);
      let exercised = 0;
      for (let at = 1; at <= whole.run.calls; at++) {
        const run = scenario();
        let woke = false;
        const played = yield* Effect.provide(
          Effect.gen(function* () {
            const queue = yield* Queue;
            const q = yield* QueueStore;
            let pending = false;
            run.onCall = (n) =>
              n === at
                ? Effect.gen(function* () {
                    yield* queue.wake;
                    pending = (yield* q.wakeups).some((w) => w.key === WAKE);
                    woke = true;
                  })
                : Effect.void;
            yield* run.drain();
            // The alarm set for what is left due: a wake in the last tick runs after the driver.
            yield* queue.runDue;
            // The wakeup it set while the step waited outlived the step's commit, and ran.
            if (woke) expect(pending, `call ${at}`).toBe(true);
            expect(
              (yield* q.wakeups).some((w) => w.key === WAKE),
              `call ${at}`,
            ).toBe(false);
            return yield* outcome(run);
          }),
          run.layer,
        );
        // A webhook can end the waits sooner, so the run makes fewer calls: a late one never comes.
        if (woke) exercised += 1;
        expect(played, `call ${at}`).toEqual(whole.outcome);
      }
      expect(exercised).toBeGreaterThan(whole.run.calls / 2);
    }),
  );
});
