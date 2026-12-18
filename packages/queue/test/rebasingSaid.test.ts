// "Rebasing onto" is said once a rebase: a start that found the branch pushed to begins it again
// with nothing new to say, but a push once the rebase is over begins a new one, which says so.
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("a push once a rebase is over begins a new one, said again", () => {
  const run = Run.onTheLane(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
      s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
    }),
  );
  let pushed = false;
  // The author pushes as the lane waits for the rebased head's checks.
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (!pushed && name === "checks" && run.rebase.rebases === 1) {
        pushed = true;
        run.gh.state.push(1 as never, "pr-1-v1");
        run.gh.state.behind.push("pr-1-v1");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tick();
      expect(pushed).toBe(true);
      expect(run.rebase.rebases).toBe(2);
      expect(run.commentsOn(1).filter((c) => c.startsWith("Rebasing onto"))).toHaveLength(2);
    }),
    run.layer,
  );
});
