import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

// A sync's ejection of a fork cut after its trigger came off, before its records: a person puts
// the trigger back before the replay. The stated limit: the replay finishes the ejection it had
// decided, the trigger off again, recorded once, and its comment tells them to add it again.
it.effect("aTriggerPutBackBetweenACutAndTheNextTickStillEndsAsDecided", () => {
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
      expect(run.labels(1)).toEqual([FAILED]); // was: the trigger kept
      expect((yield* run.events()).filter(([, k]) => k === "ejected")).toHaveLength(1); // was: none
      const said = run.commentsOn(1).filter((c) => c.startsWith("Ejected:")); // was: none
      expect(said).toHaveLength(1); // was: none
      expect(said[0]).toContain(`add \`${TRIGGER}\` again to retry`); // new: the limit's word
      expect(run.commentsOn(1).filter((c) => c.startsWith("Left the queue"))).toEqual([]); // new
    }),
    run.layer,
  );
});
