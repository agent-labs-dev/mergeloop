// A queued stack a gate refuses, its ejection cut between its layers' trigger removals: an
// eviction, or GitHub refusing the second, once or on two ticks. A later tick finishes the
// ejection; until then no read takes the stack in, and nothing reads the first layer's missing
// trigger as a person's removal.
import { expect, it } from "@effect/vitest";
import { NotPorted } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const queuedStack = (cut: "evict" | "refuse" | "refuseTwice") => {
  const run = Run.onTheLane(
    new Fake((s) => {
      s.required = ["ci"];
      s.addPr(1);
      s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
      s.addStack(20, [2, 3], [2, 3]);
    }),
  );
  let refusing = false;
  run.review = {
    hold: (_, __, heads) =>
      refusing && heads.some(([n]) => n === 2 || n === 3)
        ? Effect.fail(new NotPorted({ feature: "review", where: "this deployment" }))
        : Effect.succeedNone,
  };
  let cutDone = false;
  let refusals = cut === "refuseTwice" ? 2 : 1;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (cut === "refuseTwice" && refusals > 0 && name === "removeLabel" && args[1] === 3) {
        refusals -= 1;
        cutDone = refusals === 0;
        run.gh.state.failNext.push("removeLabel");
        return;
      }
      if (cutDone || name !== "removeLabel" || args[2] !== TRIGGER) return;
      if (cut === "evict" && args[1] === 2) {
        cutDone = true;
        run.fault = { at: n, when: "after" };
      }
      if (cut === "refuse" && args[1] === 3) {
        cutDone = true;
        run.gh.state.failNext.push("removeLabel");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
      refusing = true;
      yield* Effect.result(run.tryTick());
      run.fault = undefined;
      // A refusal for now: the gate lets the stack through once its ejection began.
      if (cut === "refuseTwice") refusing = false;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      // Refused again, the ejection is still under way: no read took the stack in to take the
      // trigger off for it, which only the ejection's finish does.
      if (cut === "refuseTwice") expect(run.labels(3)).toContain(TRIGGER);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect(cutDone).toBe(true);
      for (const n of [2, 3]) {
        expect(run.labels(n)).toEqual([FAILED]);
        expect((yield* run.exits()).filter(([p]) => p === n).map(([, o]) => o)).toEqual([
          "ejected",
        ]);
        expect(run.commentsOn(n).filter((c) => c.startsWith("Left the queue"))).toEqual([]);
      }
    }),
    run.layer,
  );
};

it.effect("queuedNonForkStackRefusedCutBetweenLayerTriggerRemovalsIsStillEjected", () =>
  queuedStack("evict"),
);

it.effect("queuedNonForkStackRefusedWhoseSecondTriggerRemovalGitHubRefusesIsStillEjected", () =>
  queuedStack("refuse"),
);

it.effect(
  "queuedNonForkStackRefusedWhoseSecondTriggerRemovalGitHubRefusesTwiceIsStillEjected",
  () => queuedStack("refuseTwice"),
);

// The stack's unlabelled layer is labelled by the queue itself (`labelLayers`) in the read that
// refuses it, after that read's count of its label events: a cut before the ejection's labels, and
// the replay finishes the ejection whole. Only a labelling by someone other than this App is a
// person's queueing again.
it.effect("aLayerTheQueueLabelledAsItRefusedTheStackIsNotTakenForAPersonsLabelling", () => {
  const run = Run.new(new Fake((s) => s.addStack(20, [2, 3], [2])));
  run.review = {
    hold: () => Effect.fail(new NotPorted({ feature: "review", where: "this deployment" })),
  };
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (run.fault === undefined && name === "addLabel" && args[2] === FAILED) {
        run.fault = { at: n, when: "before" };
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      expect(run.evictions).toBe(1);
      for (const n of [2, 3]) {
        expect(run.labels(n), `#${n}`).toEqual([FAILED]);
        expect((yield* run.exits()).filter(([p]) => p === n).map(([, o]) => o)).toEqual([
          "ejected",
        ]);
      }
    }),
    run.layer,
  );
});

// A person takes a refused PR's trigger off and puts it back after the refusal was decided, before
// the replay: the stated limit, the replay finishes the ejection decided and asks for it again.
it.effect("aPersonsLabellingAfterARefusalWasDecidedStillEndsAsDecided", () => {
  const run = Run.new(new Fake((s) => s.addPr(2)));
  run.review = {
    hold: () => Effect.fail(new NotPorted({ feature: "review", where: "this deployment" })),
  };
  let acted = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (run.fault === undefined && name === "addLabel" && args[2] === FAILED) {
        run.fault = { at: n, when: "before" };
      } else if (!acted && run.evictions > 0) {
        acted = true;
        const pr = run.gh.state.pr(2);
        pr.labels = [];
        pr.labels = [TRIGGER];
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      expect(acted).toBe(true);
      expect(run.labels(2)).toEqual([FAILED]); // was: [TRIGGER], the person's labels kept
      expect((yield* run.exits()).filter(([p]) => p === 2).map(([, o]) => o)).toEqual(["ejected"]);
    }),
    run.layer,
  );
});
