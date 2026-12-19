// A job beside the lane starts only for its unit as it was asked: retargeted onto a branch with
// no queue of its own, reshaped as a stack, or stacked where it stood alone, an ask is dropped,
// a job the sandbox has yet to take is dropped by its id, nothing of the old unit started, and a
// job running is stopped, its result not taken.
// And none starts while billing cannot be checked, though the PR stays in the lane meanwhile.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { GettingReady, NotPorted } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const n = (x: number) => x as PrNumber;

/** `ci` fails on each layer's head. */
const failingOn = (s: State, ...ns: Array<number>) => {
  s.required = ["ci"];
  for (const x of ns) s.checksOn.set(s.head(n(x)), new Map([["ci", "Failed"]]));
};

/** Billing whose gate answers as `gate.now` says. */
const billing = (run: Run) => {
  const gate = { now: "open" as "open" | "held" | "refused" };
  run.billing = {
    gate: () =>
      gate.now === "held"
        ? Effect.succeedSome({ reason: { kind: "no_subscription" }, comment: "Subscribe." })
        : gate.now === "refused"
          ? Effect.fail(new NotPorted({ feature: "billing", where: "a test" }))
          : Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: () => Effect.void,
    jobEnded: () => Effect.void,
    jobRefused: () => Effect.void,
  };
  return gate;
};

/** A lane on `main` with #`number` active, its merge's intent at `head`, and `others` behind it. */
const mergingBeside = (number: number, head: string, others: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const entry = (x: number) => ({
      number: n(x),
      priority: false,
      hold: Option.none(),
      summary: Lane.emptyPrSummary,
      layers: [],
      pin: Option.none(),
      labeled: [],
    });
    const [synced] = Lane.sync(Lane.emptyLane, [entry(number), ...others.map(entry)]);
    yield* seed(
      store.transaction(
        store.saveLane("main", {
          ...Lane.activate(synced, n(number)),
          merging: Option.some({ number: n(number), prs: [n(number)], top: n(number), head }),
        }),
      ),
    );
  });

const prepRows = Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY));

/** The layers each job asked of the sandbox was for, as its row kept it, in the order started. */
const startedLayers = (run: Run) =>
  run.gh.log.filter(([name]) => name === "sandbox.start").map(([, number]) => number as number);

/** One way the unit changes after its job was asked, and the unit it was asked as. */
interface Change {
  readonly what: string;
  readonly world: (s: State) => void;
  readonly change: (s: State) => void;
  /** The unit's number. */
  readonly unit: number;
}

const changes: ReadonlyArray<Change> = [
  {
    what: "retargeted onto a branch with no queue",
    world: (s) => {
      s.addPr(n(1));
      failingOn(s, 1);
    },
    change: (s) => s.retarget(n(1), "feature"),
    unit: 1,
  },
  {
    what: "a stack given a layer above",
    world: (s) => {
      s.addStack(n(10), [n(1), n(2)], [n(1), n(2)]);
      failingOn(s, 1, 2);
    },
    change: (s) => {
      s.addPr(n(3));
      const pr = s.pr(n(3));
      pr.baseRefName = s.pr(n(2)).headRefName;
      pr.stack = Option.some({ number: n(10), baseRefName: "main" });
      s.stacks.set(n(10), [n(1), n(2), n(3)]);
    },
    unit: 10,
  },
  {
    what: "a PR alone stacked as a stack of its number",
    world: (s) => {
      s.addPr(n(1));
      failingOn(s, 1);
    },
    change: (s) => {
      s.pr(n(1)).stack = Option.some({ number: n(1), baseRefName: "main" });
      s.stacks.set(n(1), [n(1)]);
    },
    unit: 1,
  },
];

describe("an ask beside the lane whose unit changed", () => {
  for (const c of changes)
    it.effect(`is dropped, nothing of it started: ${c.what}`, () => {
      const run = Run.new(new Fake(c.world));
      return Effect.provide(
        Effect.gen(function* () {
          // Asked, with no job run yet.
          yield* run.tick();
          const asked = yield* prepRows;
          expect(asked.map((r) => r.pr)).toEqual([c.unit]);
          c.change(run.gh.state);
          run.jobsBesideTheLane(true);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          // The old ask's row is gone, and no job was asked of the sandbox for it.
          const rows = yield* prepRows;
          expect(rows.map((r) => r.id)).not.toContain(asked[0]?.id);
          expect(startedLayers(run)).toEqual([]);
        }),
        run.layer,
      );
    });
});

describe("a job beside the lane the sandbox has yet to take, whose unit changed", () => {
  for (const c of changes)
    it.effect(`is dropped by its id, its run asked to stop: ${c.what}`, () => {
      const run = Run.new(new Fake(c.world)).jobsBesideTheLane(true);
      run.rebase.notYet = 1;
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(startedLayers(run)).toEqual([c.unit]);
          const [job] = yield* prepRows;
          c.change(run.gh.state);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          // Not asked again, nor taken: its run, if the sandbox takes it yet, is asked to stop.
          expect(
            run.gh.log.filter(([name, , id]) => name === "sandbox.start" && id === job?.id),
          ).toHaveLength(1);
          expect(run.rebase.started).toEqual([]);
          expect(run.rebase.cancelled).toEqual([job?.id]);
          expect((yield* prepRows).map((r) => r.id)).not.toContain(job?.id);
        }),
        run.layer,
      );
    });
});

describe("a job running beside the lane whose unit changed", () => {
  for (const c of changes)
    it.effect(`is stopped, and its result is not taken: ${c.what}`, () => {
      const run = Run.new(new Fake(c.world)).jobsBesideTheLane(true);
      // Its run ends in ten minutes, saying so: taken, it would leave the PR to the lane.
      run.rebase.custom = () => ({
        result: { kind: "error", reason: "the stale run", agentUnavailable: null },
        after: Duration.minutes(10),
      });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          const [job] = run.rebase.started;
          expect(job).toBeDefined();
          run.rebase.custom = undefined;
          c.change(run.gh.state);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          expect(run.rebase.cancelled).toEqual([job]);
          // Its run's result, when the runner delivers it, finds no row, and is not taken.
          yield* TestClock.adjust(Duration.minutes(10));
          yield* run.tick();
          expect(yield* run.messages(n(1), "prep-left")).not.toContain("the stale run");
          expect(run.rebase.started.filter((id) => id === job)).toHaveLength(1);
        }),
        run.layer,
      );
    });
});

describe("billing not to be checked, the PR still in the lane", () => {
  it.effect("starts no job the sandbox has yet to take while GitHub refuses its labels", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(n(1));
        failingOn(s, 1);
      }),
    ).jobsBesideTheLane(true);
    run.rebase.notYet = 1;
    const gate = billing(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(startedLayers(run)).toEqual([1]);
        // Billing cannot be checked: the PR is to be ejected, and GitHub refuses its labels.
        gate.now = "refused";
        run.gh.state.refusingLabelsOn.push(n(1));
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(run.labels(1), "still labeled").not.toContain("mergeloop:failed");
        expect(startedLayers(run), "not asked again").toEqual([1]);
        expect(run.rebase.started).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("turns no ask into a job while a gate refusing a merge ends the lane's tick", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(n(1));
        failingOn(s, 1);
      }),
    );
    const gate = billing(run);
    return Effect.provide(
      Effect.gen(function* () {
        // PR 1 asked for, with no job run yet.
        yield* run.tick();
        expect((yield* run.prepAsked()).map(([pr]) => pr)).toEqual([1]);
        // Then PR 2's merge is to be resumed beside it in the lane, and billing cannot be
        // checked: the resume's refusal returns before the lane's sync, PR 1 still in the lane.
        run.gh.state.addPr(n(2));
        yield* mergingBeside(2, run.gh.state.head(n(2)), [1]);
        gate.now = "refused";
        run.jobsBesideTheLane(true);
        yield* run.tick();
        expect(startedLayers(run)).toEqual([]);
      }),
      run.layer,
    );
  });
});
