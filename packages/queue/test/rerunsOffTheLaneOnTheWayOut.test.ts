// A rerun's row whose unit is on its way out of its lane this tick, though the lane keeps its entry:
// a stack whose label's removal the read could not finish (a removal GitHub refuses, a layer
// another lane holds), and entries the sync set aside, while a job runs too, two in one tick. Out of its lane: nothing asked, nothing refused. A stack the read leaves for a
// later tick for another reason (a label it could not add, a listing behind a merge) stays in its
// lane: its row is refused at its deadline, as any in its lane.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady, Loop, NotPorted } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const NEVER_STARTED = "GitHub did not start the failed jobs again within 2 minutes";

const asks = (run: Run) => run.gh.log.filter(([n]) => n === "rerunFailedJobs");

const rerunRows = Effect.map(
  Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
  (rows) => rows.filter((r) => r.id.includes("/rerun/")),
);

const later = (run: Run, d: Duration.Input) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(d);
    yield* run.tick();
  });

const refusals = (run: Run) =>
  Effect.map(run.flakes(), (rows) => rows.filter((f) => f.kind === "refused").map((f) => f.pr));

const layersOf = (trunk: string, n: number) =>
  Effect.map(
    Effect.flatMap(RepoStore, (s) => s.loadLane(trunk)),
    (lane) => lane.entries.find((e) => e.number === n)?.layers,
  );

const ticksDone = Effect.flatMap(RepoStore, (store) =>
  Effect.map(store.meta(Loop.META.ticksDone), (v) => Number(Option.getOrElse(v, () => "0"))),
);

/** Stack `n` of `layers` into `base`, the last one's `ci` failed, the others' passed. */
const failingOnTop = (s: State, n: number, layers: Array<number>, base = "main") => {
  s.addStack(pr(n), layers.map(pr), layers.map(pr));
  s.pr(pr(layers[0] ?? 0)).baseRefName = base;
  for (const l of layers) {
    s.pr(pr(l)).stack = Option.some({ number: pr(n), baseRefName: base });
    s.checksOn.set(s.head(pr(l)), new Map([["ci", "Passed"]]));
  }
  s.checksOn.set(s.head(pr(layers.at(-1) ?? 0)), new Map([["ci", "Failed"]]));
};

/** PR `n`, from a fork, stacked onto `below` in stack `stack`: the sync ejects that stack. */
const forkJoins = (s: State, n: number, below: number, stack: number) => {
  s.addPr(pr(n));
  s.pr(pr(n)).isCrossRepository = true;
  s.pr(pr(n)).baseRefName = s.pr(pr(below)).headRefName;
  s.pr(pr(n)).stack = Option.some({ number: pr(stack), baseRefName: "main" });
  s.stacks.set(pr(stack), [...(s.stacks.get(pr(stack)) ?? []), pr(n)]);
};

const actions = (s: State) => {
  s.required = ["ci"];
  s.actions = true;
  s.rerunNeverStarts = true;
};

describe("a rerun's stack left by the read with its label's removal under way", () => {
  it.effect("the removal refused by GitHub: dropped silently at its deadline", () => {
    const run = Run.new(
      new Fake((s) => {
        actions(s);
        failingOnTop(s, 20, [31, 30]);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        const s = run.gh.state;
        // PR 31's label off; the removal of PR 30's is refused: stack 20 left, on its way out.
        s.pr(pr(31)).labels = [];
        s.refusingLabelsOn.push(pr(30));
        yield* later(run, "2 minutes");
        expect(yield* layersOf("main", 20)).toEqual([31, 30]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusals(run)).toEqual([]);
        expect(yield* run.messages(30, "rerun-failed")).toEqual([]);
        expect(asks(run)).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect(
    "a layer another lane holds keeping its label: dropped silently at its deadline",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nbranches: [release]\n");
          s.addBranch("release");
          actions(s);
          failingOnTop(s, 20, [3]);
          s.addPr(pr(5));
          s.pr(pr(5)).baseRefName = "release";
          s.pr(pr(5)).reviewDecision = Option.some("REVIEW_REQUIRED");
          s.checksOn.set(s.head(pr(5)), new Map([["ci", "Passed"]]));
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(asks(run)).toHaveLength(1);
          const s = run.gh.state;
          // PR 5, which release holds, onto PR 3 in stack 20; PR 3's label off: the removal waits.
          s.pr(pr(5)).stack = Option.some({ number: pr(20), baseRefName: "main" });
          s.pr(pr(5)).baseRefName = s.pr(pr(3)).headRefName;
          s.stacks.set(pr(20), [pr(3), pr(5)]);
          s.pr(pr(3)).labels = [];
          yield* later(run, "2 minutes");
          expect(yield* layersOf("main", 20)).toEqual([3]);
          expect(yield* rerunRows).toEqual([]);
          expect(yield* refusals(run)).toEqual([]);
          expect(yield* run.messages(3, "rerun-failed")).toEqual([]);
        }),
        run.layer,
      );
    },
  );
});

describe("a rerun's stack left by the read for a later tick, staying", () => {
  it.effect("a new layer's label GitHub refuses to add: refused at its deadline", () => {
    const run = Run.new(
      new Fake((s) => {
        actions(s);
        failingOnTop(s, 20, [30]);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        s.addPr(pr(31));
        s.pr(pr(31)).labels = [];
        s.pr(pr(31)).baseRefName = s.pr(pr(30)).headRefName;
        s.pr(pr(31)).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.stacks.set(pr(20), [pr(30), pr(31)]);
        s.refusingLabelsOn.push(pr(31));
        yield* later(run, "2 minutes");
        expect(yield* layersOf("main", 20)).toEqual([30]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusals(run)).toEqual([30]);
        expect(yield* run.messages(30, "rerun-failed")).toEqual([NEVER_STARTED]);
      }),
      run.layer,
    );
  });

  it.effect("its listing behind a layer merged: refused at its deadline", () => {
    const run = Run.new(
      new Fake((s) => {
        actions(s);
        failingOnTop(s, 20, [29, 30]);
        s.pr(pr(29)).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        const s = run.gh.state;
        // PR 29 merged, as the queue remembers; the stack's listing still shows it for two reads,
        // so the read leaves the stack for a later tick, its entry as it was.
        const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
        yield* seed(Effect.flatMap(QueueStore, (q) => q.rememberMerged(pr(29), now + 600_000)));
        s.pr(pr(29)).state = "MERGED";
        s.merged.push(pr(29));
        s.staleStacks.set(pr(20), [[pr(29), pr(30)], 2]);
        s.pr(pr(30)).baseRefName = "main";
        yield* later(run, "2 minutes");
        expect(yield* layersOf("main", 20)).toEqual([29, 30]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusals(run)).toEqual([30]);
        expect(yield* run.messages(30, "rerun-failed")).toEqual([NEVER_STARTED]);
      }),
      run.layer,
    );
  });
});

describe("a rerun's entry set aside by the sync, while a job runs, two in one tick", () => {
  /** PR 1's job runs on main for 15 minutes. */
  const running = (also: (s: State) => void) => {
    const run = Run.new(
      new Fake((s) => {
        actions(s);
        s.addPr(pr(1));
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Passed"]]));
        also(s);
      }),
    ).jobsBesideTheLane(true);
    const started = new Set<string>();
    run.rebase.custom = (job) => {
      started.add(job.trunk);
      return { after: Duration.minutes(15), result: run.rebase.rebase(job, "resolve") };
    };
    const start = Effect.gen(function* () {
      yield* run.webhook();
      yield* run.alarms(Effect.map(rerunRows, (rows) => started.has("main") && rows.length > 0));
      expect(Option.isSome(yield* (yield* QueueStore).run("main"))).toBe(true);
    });
    return { run, start };
  };

  it.effect("ejected with its label writes refused while a job runs: asks nothing", () => {
    const { run, start } = running((s) => {
      failingOnTop(s, 20, [30]);
      s.failNext.push("rerunFailedJobs");
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* start;
        expect(asks(run)).toHaveLength(1);
        const before = yield* ticksDone;
        const s = run.gh.state;
        forkJoins(s, 31, 30, 20);
        s.refusingLabelsOn.push(pr(30));
        yield* run.alarms(Effect.map(ticksDone, (n) => n > before));
        expect(Option.isSome(yield* (yield* QueueStore).run("main"))).toBe(true);
        expect(yield* layersOf("main", 20)).toEqual([30]);
        expect(asks(run)).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("let go of past the share while a job runs, at its deadline: dropped silently", () => {
    const { run, start } = running((s) => {
      for (let n = 2; n <= 11; n++) {
        s.addPr(pr(n));
        s.pr(pr(n)).reviewDecision = Option.some("REVIEW_REQUIRED");
        s.checksOn.set(s.head(pr(n)), new Map([["ci", "Passed"]]));
      }
      failingOnTop(s, 20, [30]);
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* start;
        yield* run.alarms(
          Effect.map(
            Effect.clockWith((c) => c.currentTimeMillis),
            (now) => now >= 110_000,
          ),
        );
        const s = run.gh.state;
        for (let n = 2; n <= 11; n++) s.pr(pr(n)).labels = [];
        forkJoins(s, 31, 30, 20);
        const before = yield* ticksDone;
        yield* run.alarms(
          Effect.gen(function* () {
            const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
            return now >= 120_000 && (yield* ticksDone) > before;
          }),
        );
        expect(Option.isSome(yield* (yield* QueueStore).run("main"))).toBe(true);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusals(run)).toEqual([]);
        expect(yield* run.messages(30, "rerun-failed")).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("two set aside in one tick: neither asks", () => {
    const run = Run.new(
      new Fake((s) => {
        actions(s);
        s.required = ["ci"];
        for (let n = 2; n <= 11; n++) {
          s.addPr(pr(n));
          s.pr(pr(n)).reviewDecision = Option.some("REVIEW_REQUIRED");
          s.checksOn.set(s.head(pr(n)), new Map([["ci", "Passed"]]));
        }
        failingOnTop(s, 20, [30]);
        failingOnTop(s, 21, [40]);
        s.failNext.push("rerunFailedJobs", "rerunFailedJobs");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(2);
        const s = run.gh.state;
        for (let n = 2; n <= 11; n++) s.pr(pr(n)).labels = [];
        forkJoins(s, 31, 30, 20);
        forkJoins(s, 41, 40, 21);
        yield* later(run, "10 seconds");
        expect(yield* layersOf("main", 20)).toEqual([30]);
        expect(yield* layersOf("main", 21)).toEqual([40]);
        expect(asks(run)).toHaveLength(2);
      }),
      run.layer,
    );
  });
});

describe("a unit set aside by the sync, its job beside the lane", () => {
  it.effect(
    "billing's gate refusing it, its labels refused, while its fix runs: asked to stop",
    () => {
      let refusing = false;
      const run = Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(pr(1));
          s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
        }),
      ).jobsBesideTheLane(true);
      run.billing = {
        gate: () =>
          refusing
            ? Effect.fail(new NotPorted({ feature: "billing", where: "this deployment" }))
            : Effect.succeedNone,
        queued: () => Effect.void,
        jobStarted: () => Effect.void,
        jobEnded: () => Effect.void,
        jobRefused: () => Effect.void,
      };
      run.rebase.custom = (job) => ({
        after: Duration.minutes(10),
        result: run.rebase.rebase(job, "resolve"),
      });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.webhook();
          yield* run.alarms(Effect.sync(() => run.rebase.started.length > 0));
          expect(run.rebase.cancelled).toEqual([]);
          // Billing's gate now refuses: the sync ejects PR 1, and GitHub refuses its labels, so its
          // entry stays a tick longer, set aside.
          refusing = true;
          run.gh.state.refusingLabelsOn.push(pr(1));
          const before = yield* ticksDone;
          yield* run.alarms(Effect.map(ticksDone, (n) => n > before));
          expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([1]);
          expect(run.rebase.cancelled).toEqual(run.rebase.started);
        }),
        run.layer,
      );
    },
  );
});
