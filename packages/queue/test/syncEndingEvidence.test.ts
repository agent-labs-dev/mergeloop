// What a replay takes from a read of an ending's PRs: only what the read positively shows. A
// person's labelling at the very position the decision's read ended counts; a read with no count
// of the PR's label events shows no labelling, and the ending is finished as decided.
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

/** A fork behind its trunk an organization owns: the sync ejects it. */
const blockedFork = () =>
  Run.new(
    new Fake((s) => {
      s.required = ["ci"];
      s.addForkPr(1);
      s.behind.push("pr-1-v0");
      s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      s.pr(1).headRepository = Option.some({
        nameWithOwner: "org/r",
        owner: { kind: "Organization" },
      });
    }),
  );

it.effect("aReadWithNoCountOfLabelEventsShowsNoLabellingAndTheEndingIsFinished", () => {
  const run = blockedFork();
  run.withForksLabeled();
  run.gh.state.uncounted.add(1);
  // Cut between its two label writes: the failed label on, the trigger not yet off.
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (run.fault === undefined && name === "addLabel" && args[1] === 1 && args[2] === FAILED) {
        run.fault = { at: n, when: "after" };
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      expect(run.evictions).toBe(1);
      expect(run.labels(1)).toEqual([FAILED]);
      expect((yield* run.events()).filter(([, k]) => k === "ejected")).toHaveLength(1);
    }),
    run.layer,
  );
});

it.effect("aPersonsLabellingAtTheDecisionsOwnPositionIsKept", () => {
  // A stack whose top layer, a fork, carries no trigger: the sync ejects the stack.
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10, [1, 2, 3], [1, 2]);
      s.pr(3).isCrossRepository = true;
    }),
  );
  let acted = false;
  // Cut right before the ejection's first label write, its mark committed: the person then labels
  // the fork layer, its first label event since the decision's read.
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (run.fault === undefined && name === "addLabel" && args[2] === FAILED) {
        run.fault = { at: n, when: "before" };
      } else if (!acted && run.evictions > 0) {
        acted = true;
        const pr = run.gh.state.pr(3);
        pr.labels = [...pr.labels, TRIGGER];
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      expect(acted).toBe(true);
      expect(run.labels(3)).toContain(TRIGGER);
      expect(run.labels(1)).not.toContain(FAILED);
      for (const n of [1, 2, 3]) {
        expect((yield* run.events()).filter(([p, k]) => p === n && k === "ejected")).toHaveLength(
          1,
        );
      }
    }),
    run.layer,
  );
});
