// Generated shapes of a repo's queue for the differential against main (`sameAsMain`) and the
// crash-safety sweep: one or two trunks; a stack of two or three non-fork drafts, held so it stays
// queued; then, two minutes in, the stored entry and the unit read made to differ (a layer added on
// top, a layer unstacked keeping its label, the stack retargeted to the other trunk, a layer moved
// alone to it) and one of the sync's endings set going (a fork layer joining the stack, a fork
// blocked behind its trunk, a queued fork pushed to).
import { Lane, type PrNumber } from "@mergeloop/core";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ENDINGS, make as endedEnqueue } from "./endedEnqueue.ts";
import { Fake, TRIGGER } from "./FakeGitHub.ts";
import { type Env, Run } from "./Run.ts";

const MIN = 60_000;

type Reshape = "none" | "addTop" | "unstackKeep" | "retarget" | "aloneElsewhere";
type EndingKind = "none" | "forkLayer" | "blockedFork" | "pushedFork";

/** A generated shape: its run, what the store holds before it, and the crash sweep's one gap. */
export interface Shape {
  readonly name: string;
  readonly make: () => Run;
  readonly seed?: (run: Run) => Effect.Effect<void, unknown, Env>;
  readonly gap?: "outboxWakeup";
  /**
   * For the differential alone. Cut, its replay is the finishing tick, so the mark holds the repo
   * a tick before the uncut step's would: the PR labelled with it is queued after the refusal, not
   * in the same sync, and each tick of the refusal writes the ending's labels again, as many times
   * as ticks fall in it.
   */
  readonly differential?: true;
}

export const generated = (): Array<Shape> => {
  const out: Array<Shape> = [];
  for (const trunks of [1, 2] as const) {
    for (const size of [2, 3] as const) {
      for (const reshape of [
        "none",
        "addTop",
        "unstackKeep",
        "retarget",
        "aloneElsewhere",
      ] as const satisfies ReadonlyArray<Reshape>) {
        if (trunks === 1 && (reshape === "retarget" || reshape === "aloneElsewhere")) continue;
        for (const ending of [
          "none",
          "forkLayer",
          "blockedFork",
          "pushedFork",
        ] as const satisfies ReadonlyArray<EndingKind>) {
          out.push({
            name: `generated: ${trunks} trunk(s), a stack of ${size}, ${reshape}, ${ending}`,
            make: () => shape(trunks, size, reshape, ending),
          });
        }
      }
    }
  }
  return [...out, ...extended(), ...resumed(), ...refused(), ...running()];
};

/** A fork from an organization's repo, behind its trunk: MergeLoop cannot push its rebase. */
const blocked = (s: Fake["state"], n: number) => {
  s.addForkPr(n);
  s.required = ["ci"];
  s.behind.push(`pr-${n}-v0`);
  s.checksOn.set(`pr-${n}-v0`, new Map([["ci", "Pending"]]));
  s.pr(n).headRepository = Option.some({
    nameWithOwner: "org/r",
    owner: { kind: "Organization" },
  });
};

/** Stack 10 of `layers`, on `base`. */
const restack = (s: Fake["state"], layers: ReadonlyArray<number>, base: string) => {
  s.stacks.set(10 as never, layers as never);
  layers.forEach((n, i) => {
    const pr = s.pr(n);
    pr.stack = Option.some({ number: 10 as never, baseRefName: base });
    pr.baseRefName = i === 0 ? base : `pr-${layers[i - 1]}`;
  });
};

/** A fork layer joins stack 10: the sync ejects the stack, a fork in it. */
const forkJoins = (s: Fake["state"], base = "main") => {
  s.addForkPr(70);
  s.pr(70).labels = [TRIGGER];
  restack(s, [...((s.stacks.get(10 as never) ?? []) as Array<number>), 70], base);
};

/**
 * The reviewer's extended shapes: three trunks; a stack across two trunks; two endings in one
 * sync; an ending beside an ordinary enqueue; more than ten PRs leaving with a fork's drop; a PR
 * closed, merged or deleted among an ending's PRs, enqueued or never enqueued.
 */
const extended = (): Array<Shape> => {
  const make =
    (
      branches: ReadonlyArray<string>,
      setup: (s: Fake["state"]) => void,
      change: (s: Fake["state"]) => void,
    ) =>
    () => {
      const run = Run.new(
        new Fake((s) => {
          if (branches.length > 0) {
            s.config = Option.some(`version: 1\nbranches: [${branches.join(", ")}]\n`);
            for (const b of branches) s.branches.set(b, `${b}-0`);
          }
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).isDraft = true;
          s.pr(2).isDraft = true;
          setup(s);
        }),
      );
      run.config = { ...run.config, webhooks: true };
      run.withForksLabeled();
      run.at(2 * MIN, change);
      return run;
    };
  const draft = (s: Fake["state"], n: number) => {
    s.addPr(n);
    s.pr(n).isDraft = true;
  };
  return [
    {
      name: "extended: three trunks, the stack retargeted, a fork layer joining it",
      make: make(
        ["release", "next"],
        () => {},
        (s) => {
          restack(s, [1, 2], "next");
          forkJoins(s, "next");
        },
      ),
    },
    {
      name: "extended: a PR queued on release joining the stack on main, a fork layer joining it",
      // Main takes the stack only once release lets PR 4 go, a tick later, as a PR is in one lane
      // at a time. A cut in that longer run leaves the outbox's wakeup armed with nothing left to
      // deliver, which its next alarm disarms (`OUTBOX_WAKEUP`).
      gap: "outboxWakeup",
      make: make(
        ["release"],
        (s) => {
          draft(s, 4);
          s.pr(4).baseRefName = "release";
        },
        (s) => {
          restack(s, [1, 2, 4], "main");
          forkJoins(s);
        },
      ),
    },
    {
      name: "extended: two endings in one sync",
      make: make(
        [],
        (s) => blocked(s, 50),
        (s) => forkJoins(s),
      ),
    },
    {
      name: "extended: an ending beside an ordinary enqueue",
      make: make(
        [],
        () => {},
        (s) => {
          forkJoins(s);
          draft(s, 80);
        },
      ),
    },
    {
      name: "extended: more than ten PRs leaving, with a queued fork pushed to",
      gap: "outboxWakeup",
      make: make(
        [],
        (s) => {
          for (let n = 101; n <= 112; n++) draft(s, n);
          s.addForkPr(50);
          s.pr(50).isDraft = true;
        },
        (s) => {
          for (let n = 101; n <= 112; n++) s.pr(n).labels = [];
          s.push(50 as never, "pr-50-v1");
        },
      ),
    },
    ...(["CLOSED", "MERGED", "deleted"] as const).flatMap((how) => [
      {
        name: `extended: a queued layer ${how.toLowerCase()} as a fork layer joins the stack`,
        make: make(
          [],
          () => {},
          (s) => {
            forkJoins(s);
            if (how === "deleted") s.prs.delete(2 as never);
            else s.pr(2).state = how;
          },
        ),
      },
      {
        name: `extended: a fork layer, never queued, ${how.toLowerCase()} as the stack is read`,
        make: make(
          [],
          () => {},
          (s) => {
            forkJoins(s);
            s.addForkPr(71);
            s.pr(71).labels = [TRIGGER];
            restack(s, [1, 2, 70, 71], "main");
            if (how === "deleted") s.prs.delete(71 as never);
            else s.pr(71).state = how;
          },
        ),
      },
    ]),
  ];
};

/**
 * Each sync ending decided for the entry whose merge the tick resumes: a merge intent stored for
 * it, as a merge step cut or failed leaves one, which the resume finds not landed and drops before
 * the sync ends the entry. The stack's top is then merged outside, which a merge intent left
 * behind would take for its own; the endings sweep labels each again in the cut's window.
 */
const resumed = (): Array<Shape> => {
  const intent = (
    unit: PrNumber,
    prs: ReadonlyArray<PrNumber>,
    extra: Effect.Effect<void, unknown, RepoStore> = Effect.void,
  ) =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const top = prs.at(-1) ?? unit;
      const [synced] = Lane.sync(Lane.emptyLane, [
        {
          number: unit,
          priority: false,
          hold: Option.none(),
          summary: Lane.emptyPrSummary,
          layers: prs.length > 1 ? prs : [],
          labeled: prs.length > 1 ? prs : [],
          pin: prs.length > 1 ? Option.none() : Option.some(`pr-${unit}-v0`),
        },
      ]);
      yield* store.transaction(
        Effect.gen(function* () {
          for (const n of prs) yield* store.record(n, "enqueued", "added to the queue", 0);
          yield* extra;
          yield* store.saveLane("main", {
            ...Lane.activate(synced, unit),
            merging: Option.some({ number: unit, prs: [...prs], top, head: `pr-${top}-v0` }),
          });
        }),
      );
    });
  const n = (x: number) => x as PrNumber;
  return [
    {
      name: "resumed: a fork's drop, its labelling not its pin's",
      // Its drop comes a tick after the screened resume: a cut at one of that tick's commits
      // leaves the outbox's wakeup armed with nothing left to deliver (`OUTBOX_WAKEUP`).
      gap: "outboxWakeup",
      make: () => {
        const run = Run.new(
          new Fake((s) => {
            s.addForkPr(1);
            s.pr(1).labelEvents = [
              { kind: "unlabeled", label: TRIGGER, at: 10_000 },
              { kind: "labeled", label: TRIGGER, at: 20_000 },
            ];
          }),
        );
        run.config = { ...run.config, webhooks: true };
        return run;
      },
      seed: () =>
        intent(
          n(1),
          [n(1)],
          Effect.flatMap(RepoStore, (store) =>
            store.setLabelHead(n(1), TRIGGER, "pr-1-v0", 20_000),
          ),
        ),
    },
    {
      name: "resumed: a stack's ejection, a fork layer joining it",
      make: () => {
        const run = Run.new(
          new Fake((s) => {
            s.addStack(10, [1, 2], [1, 2]);
            s.pr(1).isDraft = true;
            s.pr(2).isDraft = true;
            forkJoins(s);
          }),
        );
        run.config = { ...run.config, webhooks: true };
        run.withForksLabeled();
        run.at(2 * MIN, (s) => {
          s.pr(2).state = "MERGED";
          s.mergeCommits.set(2 as PrNumber, "outside-2");
        });
        return run;
      },
      seed: () => intent(n(10), [n(1), n(2)]),
    },
    {
      name: "resumed: a fork's ejection, blocked behind its trunk",
      make: () => {
        const run = Run.new(new Fake((s) => blocked(s, 1)));
        run.config = { ...run.config, webhooks: true };
        run.withForksLabeled();
        return run;
      },
      seed: () =>
        intent(
          n(1),
          [n(1)],
          Effect.flatMap(RepoStore, (store) => store.setLabelHead(n(1), TRIGGER, "pr-1-v0", 0)),
        ),
    },
  ];
};

/**
 * A sync ending whose trigger removal GitHub refuses for three minutes, with no cut; a ready PR
 * labelled with it, and one labelled a minute later. Main's sync sets the refused unit aside and
 * queues the later PR meanwhile; here the mark holds the repo until the ending's labels are
 * written, and the later PR is queued after it (`sameAsMain`, `DIFFERS`).
 */
/**
 * A running PR's enqueue ended by another step (`endedEnqueue.ts`): a fork layer joining its stack
 * here or on the other trunk, or the PR retargeted there, as its sandbox job runs, as it polls its
 * checks, as it asks for its merge, or as GitHub has its merge pending.
 */
const running = (): Array<Shape> =>
  ENDINGS.flatMap((ending) =>
    (["sandbox", "poll", "mergeAsk", "mergeStatus"] as const).map((when) => ({
      name: `running: ${ending}, ${when}`,
      make: () => endedEnqueue(ending, when, false).run,
      // The ending comes at a call of the run's ask or poll, which a cut's replay makes again: cut,
      // it lands before the ask (the run then retires, asking nothing) or moves among the polls.
      // `endedEnqueues` cuts these rows against its rules; the differential holds them as main's.
      ...(when === "mergeAsk" || when === "mergeStatus" ? { differential: true as const } : {}),
    })),
  );

const refused = (): Array<Shape> => [
  {
    name: "refused: a fork layer's ejection, its trigger removal refused for three minutes",
    differential: true,
    make: () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).isDraft = true;
          s.pr(2).isDraft = true;
        }),
      );
      run.config = { ...run.config, webhooks: true };
      run.withForksLabeled();
      let refusing = false;
      run.at(2 * MIN, (s) => {
        forkJoins(s);
        s.addPr(80);
        refusing = true;
      });
      run.at(3 * MIN, (s) => {
        s.addPr(81);
      });
      run.at(5 * MIN, () => {
        refusing = false;
      });
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          if (refusing && name === "removeLabel" && args[1] === 70 && args[2] === TRIGGER) {
            run.gh.state.failNext.push("removeLabel");
          }
        });
      return run;
    },
  },
];

/** Stack 10 of `size` non-fork drafts, held so it stays queued; then what changes at 2 minutes. */
const shape = (trunks: 1 | 2, size: 2 | 3, reshape: Reshape, ending: EndingKind) => {
  const layers = size === 2 ? [1, 2] : [1, 2, 3];
  const run = Run.new(
    new Fake((s) => {
      if (trunks === 2) {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.branches.set("release", "rel-0");
      }
      s.addStack(10, layers, layers);
      for (const n of layers) s.pr(n).isDraft = true;
      if (ending === "blockedFork" || ending === "pushedFork") {
        s.addForkPr(50);
        s.pr(50).isDraft = ending === "pushedFork";
        if (ending === "blockedFork") {
          s.required = ["ci"];
          s.behind.push("pr-50-v0");
          s.checksOn.set("pr-50-v0", new Map([["ci", "Pending"]]));
          s.pr(50).headRepository = Option.some({
            nameWithOwner: "org/r",
            owner: { kind: "Organization" },
          });
        }
      }
    }),
  );
  run.config = { ...run.config, webhooks: true };
  run.withForksLabeled();
  const stackOn = (s: Fake["state"], prs: ReadonlyArray<number>, base: string) => {
    s.stacks.set(10 as never, prs as never);
    prs.forEach((n, i) => {
      const pr = s.pr(n);
      pr.stack = Option.some({ number: 10 as never, baseRefName: base });
      pr.baseRefName = i === 0 ? base : `pr-${prs[i - 1]}`;
    });
  };
  run.at(2 * MIN, (s) => {
    const top = layers.at(-1) ?? 1;
    if (reshape === "addTop") {
      s.addPr(60);
      s.pr(60).isDraft = true;
      stackOn(s, [...layers, 60], "main");
    }
    if (reshape === "unstackKeep") {
      stackOn(s, layers.slice(0, -1), "main");
      s.pr(top).stack = Option.none();
      s.pr(top).baseRefName = "main";
    }
    if (reshape === "retarget") stackOn(s, layers, "release");
    if (reshape === "aloneElsewhere") {
      stackOn(s, layers.slice(0, -1), "main");
      s.pr(top).stack = Option.none();
      s.pr(top).baseRefName = "release";
    }
    if (ending === "forkLayer") {
      s.addForkPr(70);
      s.pr(70).labels = [TRIGGER];
      const now = [...(s.stacks.get(10 as never) ?? [])] as Array<number>;
      stackOn(
        s,
        [...now, 70],
        s.pr(now[0] ?? 1).stack.pipe(
          Option.map((x) => x.baseRefName),
          Option.getOrElse(() => "main"),
        ),
      );
    }
    if (ending === "pushedFork") s.push(50 as never, "pr-50-v1");
  });
  return run;
};
