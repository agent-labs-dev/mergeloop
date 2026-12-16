// Generated shapes of a repo's queue for the differential against main (`sameAsMain`) and the
// crash-safety sweep: one or two trunks; a stack of two or three non-fork drafts, held so it stays
// queued; then, two minutes in, the stored entry and the unit read made to differ (a layer added on
// top, a layer unstacked keeping its label, the stack retargeted to the other trunk, a layer moved
// alone to it) and one of the sync's endings set going (a fork layer joining the stack, a fork
// blocked behind its trunk, a queued fork pushed to).
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "./FakeGitHub.ts";
import { Run } from "./Run.ts";

const MIN = 60_000;

type Reshape = "none" | "addTop" | "unstackKeep" | "retarget" | "aloneElsewhere";
type EndingKind = "none" | "forkLayer" | "blockedFork" | "pushedFork";

export const generated = () => {
  const out: Array<{ name: string; make: () => Run; gap?: "outboxWakeup" }> = [];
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
  return [...out, ...extended()];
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
const extended = (): Array<{ name: string; make: () => Run; gap?: "outboxWakeup" }> => {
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
