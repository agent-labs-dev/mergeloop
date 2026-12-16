// Rule 2, generated: anything wrong about one PR leaves that PR as it was, and nothing else stops.
// For each check of a commit and each rule a read must keep, a fault makes it fire for one PR at
// every alarm, for good: beside it a healthy PR in the same lane and one in another lane. The
// healthy ones merge as they would alone; the faulty PR stays exactly as it was, and a fault of a
// commit is said in its events each time; once the fault is gone, the PR goes on.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

/** The faulty PR: 3, in `main` beside the healthy 1; the healthy 2 is in `release`. */
const BAD = pr(3);

/**
 * Where a fault fires: as the faulty PR joins, as it leaves (its trigger taken off), or while it
 * waits in its lane, queued.
 */
type When = "joining" | "leaving" | "staying";

interface Fault {
  readonly name: string;
  readonly when: When;
  /** Whether a commit's check sets it aside, said in its events: a read's fault is said in logs. */
  readonly said: boolean;
  /** Puts the PRs on GitHub: the faulty one too. */
  readonly setup?: (s: State) => void;
  readonly on: (run: Run) => void;
  readonly off: (run: Run) => void;
}

const holding = (lane: Lane.Lane) => lane.entries.find((e) => Lane.prs(e).includes(BAD));

/** The faulty PR's entry, as it joined: what an ending that left it would keep. */
let joined: Lane.Entry | undefined;

const FAULTS: ReadonlyArray<Fault> = [
  {
    name: "a PR is in one entry of one lane",
    when: "joining",
    said: true,
    on: (run) => {
      run.defect.lane = (_, lane) => {
        const e = holding(lane);
        return e === undefined ? lane : { ...lane, entries: [...lane.entries, e] };
      };
    },
    off: (run) => {
      run.defect.lane = undefined;
    },
  },
  {
    name: "an ending leaves no entry",
    when: "leaving",
    said: true,
    on: (run) => {
      run.defect.lane = (trunk, lane) =>
        trunk === "main" && joined !== undefined && holding(lane) === undefined
          ? { ...lane, entries: [...lane.entries, joined] }
          : lane;
    },
    off: (run) => {
      run.defect.lane = undefined;
    },
  },
  {
    name: "an entry leaves with its end",
    when: "leaving",
    said: true,
    on: (run) => {
      run.defect.exits = (n) => (n === BAD ? 0 : 1);
    },
    off: (run) => {
      run.defect.exits = undefined;
    },
  },
  {
    name: "an enqueue ends once",
    when: "leaving",
    said: true,
    on: (run) => {
      run.defect.open = (n) => n !== BAD;
    },
    off: (run) => {
      run.defect.open = undefined;
    },
  },
  {
    // A store call inside a read of the PR alone fails: the read names the PR.
    name: "a read of the PR has its store",
    when: "leaving",
    said: true,
    on: (run) => {
      run.defect.counts = (prs) => prs.length === 1 && prs[0] === BAD;
    },
    off: (run) => {
      run.defect.counts = undefined;
    },
  },
  {
    name: "a read's count is its events'",
    when: "joining",
    said: false,
    on: (run) => run.gh.state.miscounted.set(BAD, 1_000_000),
    off: (run) => run.gh.state.miscounted.delete(BAD),
  },
  {
    name: "a stack's layers are read",
    when: "joining",
    said: false,
    setup: (s) => {
      s.addStack(pr(30), [BAD, pr(4)], [BAD, pr(4)]);
    },
    on: (run) => {
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          if (name === "stackLayers" && args[1] === 30) run.gh.state.failNext.push(name);
        });
    },
    off: (run) => {
      run.onCall = undefined;
    },
  },
  {
    name: "a stack's layers are listed",
    when: "staying",
    said: false,
    setup: (s) => {
      s.addStack(pr(30), [BAD, pr(4)], [BAD, pr(4)]);
    },
    // GitHub's stack read lists no layer while its listing has them open and labeled.
    on: (run) => run.gh.state.staleStacks.set(pr(30), [[], 1_000_000]),
    off: (run) => run.gh.state.staleStacks.delete(pr(30)),
  },
  {
    name: "a PR is in one unit",
    when: "joining",
    said: false,
    setup: (s) => {
      // GitHub's listing has it alone; the stack it left still lists it.
      s.addPr(BAD);
      s.addStack(pr(30), [pr(4)], [pr(4)]);
    },
    on: (run) => run.gh.state.staleStacks.set(pr(30), [[BAD, pr(4)], 1_000_000]),
    off: (run) => run.gh.state.staleStacks.delete(pr(30)),
  },
];

const lanes = Effect.flatMap(RepoStore, (store) => store.lanes);
const inLanes = (n: number) =>
  Effect.map(lanes, (ls) => ls.some((l) => l.lane.entries.some((e) => Lane.prs(e).includes(n))));

describe("a fault about one PR", () => {
  for (const fault of FAULTS) {
    it.effect(`${fault.name}: leaves that PR as it was, and stops nothing else`, () => {
      joined = undefined;
      const run = Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some("version: 1\nbranches: [main, release]\n");
          s.addPr(pr(1));
          s.addPr(pr(2));
          s.retarget(pr(2), "release");
          if (fault.setup === undefined) s.addPr(BAD);
          else fault.setup(s);
        }),
      );
      // The faulty PR waits on its review until the fault is gone, so it never runs meanwhile.
      let review = true;
      run.review = {
        hold: (_, heads) =>
          review && heads.some(([n]) => n === BAD)
            ? Effect.succeedSome({ kind: "reviewing" } as const)
            : Effect.succeedNone,
      };
      return Effect.provide(
        Effect.gen(function* () {
          if (fault.when !== "joining") {
            yield* run.webhook();
            yield* run.alarms(inLanes(BAD), 300);
            joined = (yield* lanes).flatMap((l) => l.lane.entries).find((e) => e.number === BAD);
            if (fault.when === "leaving") run.gh.state.pr(BAD).labels = [];
          }
          fault.on(run);
          yield* run.webhook();
          const healthy = () => run.gh.state.merged.includes(1) && run.gh.state.merged.includes(2);
          yield* run.alarms(healthy, 400);
          // Alarm after alarm, the faulty PR stays as it was.
          const before = (yield* run.kinds(BAD)).filter((k) => k === "set-aside").length;
          let n = 0;
          yield* run.alarms(() => n++ >= 5, 10);
          expect(yield* inLanes(BAD)).toBe(fault.when !== "joining");
          expect(run.gh.state.merged).not.toContain(BAD);
          expect((yield* run.kinds(BAD)).filter((k) => k !== "set-aside" && k !== "held")).toEqual(
            fault.when !== "joining" ? ["enqueued"] : [],
          );
          // Said once while it stands, not each time (a standing condition), and said it is.
          if (fault.said) {
            const after = (yield* run.kinds(BAD)).filter((k) => k === "set-aside").length;
            expect(after).toBeGreaterThanOrEqual(Math.max(before, 1));
          }
          // The fault gone, it goes on: it merges, or leaves as its trigger is off.
          fault.off(run);
          review = false;
          yield* run.alarms(
            fault.when === "leaving"
              ? Effect.map(inLanes(BAD), (in_) => !in_)
              : Effect.sync(() => run.gh.state.merged.includes(BAD)),
            400,
          );
        }),
        run.layer,
      );
    });
  }
});

describe("a read that two units hold a PR in", () => {
  // GitHub's listing has #11 alone; the stack it left still lists it. The read holds #11 out
  // itself: no commit's check has to set it aside.
  it.effect("holdsThePrOutBeforeAnyCommit", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(11));
        s.addStack(pr(20), [pr(12)], [pr(12)]);
        s.staleStacks.set(pr(20), [[pr(11), pr(12)], 1]);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        expect((yield* run.tryTick())._tag).toBe("Success");
        expect(yield* inLanes(11)).toBe(false);
        expect(yield* run.kinds(pr(11))).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("a running PR whose ending a check refuses", () => {
  // Its job fails its checks; the exit of its ejection is lost (a defect). The lane step fails,
  // loudly, and counts on main's clock: its run stays, and no step goes on without its PR; once
  // the defect is gone, it is ejected.
  it.effect("failsTheLaneStepOnMainsClock", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        run.defect.exits = (n) => (n === 1 ? 0 : 1);
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(
            Effect.flatMap(QueueStore, (q) => q.failingSince("main", pr(1))),
            Option.isSome,
          ),
          50,
        );
        expect(yield* run.kinds(pr(1))).not.toContain("set-aside");
        expect(yield* run.kinds(pr(1))).not.toContain("ejected");
        expect(yield* inLanes(1)).toBe(true);
        run.defect.exits = undefined;
        yield* run.alarms(
          Effect.map(inLanes(1), (in_) => !in_),
          100,
        );
        expect(yield* run.kinds(pr(1))).toContain("ejected");
      }),
      run.layer,
    );
  });
});

describe("two PRs whose reads fail in one tick", () => {
  // #3 and #5 leave the queue (a person took their trigger off), and every read of either fails:
  // the tick is done again without #3, then without both, and #1 merges.
  it.effect("areSetAsideBothAndTheRestGoesOn", () => {
    const run = Run.new(
      new Fake((s) => {
        for (const n of [1, 3, 5]) s.addPr(pr(n));
        s.pr(pr(1)).labels = [];
      }),
    );
    let review = true;
    run.review = {
      hold: (_, heads) =>
        review && heads.some(([n]) => n === 3 || n === 5)
          ? Effect.succeedSome({ kind: "reviewing" } as const)
          : Effect.succeedNone,
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(Effect.all([inLanes(3), inLanes(5)]), ([a, b]) => a && b),
          200,
        );
        for (const n of [3, 5]) run.gh.state.pr(pr(n)).labels = [];
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (name === "pullRequest" && (args[1] === 3 || args[1] === 5)) {
              run.gh.state.failNext.push(name);
            }
          });
        run.gh.state.pr(pr(1)).labels = [TRIGGER];
        yield* run.webhook();
        yield* run.alarms(() => run.gh.state.merged.includes(1), 300);
        expect(yield* inLanes(3)).toBe(true);
        expect(yield* inLanes(5)).toBe(true);
        run.onCall = undefined;
        review = false;
        yield* run.alarms(
          Effect.map(Effect.all([inLanes(3), inLanes(5)]), ([a, b]) => !a && !b),
          300,
        );
      }),
      run.layer,
    );
  });
});
