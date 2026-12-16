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
  const out: Array<{ name: string; make: () => Run }> = [];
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
  return out;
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
