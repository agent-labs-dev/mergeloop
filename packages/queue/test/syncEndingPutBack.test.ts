import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

// A sync's ejection of a fork cut after its trigger came off, before its records: a person puts
// the trigger back before the replay. The replay records the ejection that was decided, once, and
// the read shows the person's labelling after the decision, so it writes none of the ending's
// labels: the person's trigger stays, for the next read to take as a new queueing.
it.effect("aTriggerPutBackAfterACutEjectionIsKeptAndTheEjectionRecordedOnce", () => {
  const run = Run.new(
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
  run.withForksLabeled();
  run.replayDelay = 31_000;
  let cut = false;
  let acted = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (!cut && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
        cut = true;
        run.fault = { at: n, when: "after" };
      } else if (cut && !acted && run.evictions > 0) {
        acted = true;
        const pr = run.gh.state.pr(1);
        pr.labels = [...pr.labels, TRIGGER];
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      expect(acted).toBe(true);
      yield* run.tryTick();
      expect(run.labels(1)).toContain(TRIGGER);
      expect((yield* run.events()).filter(([, k]) => k === "ejected")).toHaveLength(1); // was: none
      expect(run.commentsOn(1).filter((c) => c.startsWith("Ejected:"))).toHaveLength(1); // was: none
      expect(run.commentsOn(1).filter((c) => c.startsWith("Left the queue"))).toEqual([]); // new
    }),
    run.layer,
  );
});
