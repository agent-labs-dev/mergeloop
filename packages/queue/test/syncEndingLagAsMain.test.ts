// What a sync decides from a snapshot that lags its own ejection, and what it decides of a PR a
// person queued again on the same head. The queue acts on what the snapshot shows: a PR that still
// carries the trigger label one tick after the ejection took it off reads exactly as one a person
// labeled again on that head, with no push, and the snapshot alone cannot tell the two apart.
// Taking the first for a lag would leave the second labeled and never judged; so a lagging read
// records the ejection again, and a PR queued again is judged again. The Rust's queue does the
// same: a PR carrying the trigger with the failed label still on is queued again, the failed label
// taken off. A merge is the exception: the queue remembers it, and no read takes the PR meanwhile.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { NotPorted } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { play, scenarios } from "./support/crashSafety.ts";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const one = 1 as PrNumber;

/** PR 1 queued, held for its review; billing, once `gate.refusing`, cannot be checked. */
const held = () => {
  const run = Run.onTheLane(
    new Fake((s) => {
      s.addPr(one);
      s.pr(one).reviewDecision = Option.some("REVIEW_REQUIRED");
    }),
  );
  const gate = { refusing: false };
  run.billing = {
    gate: () =>
      gate.refusing
        ? Effect.fail(new NotPorted({ feature: "billing", where: "a test" }))
        : Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: () => Effect.void,
    jobEnded: () => Effect.void,
    jobRefused: () => Effect.void,
  };
  return { run, gate };
};

const ejections = (run: Run) =>
  Effect.map(run.kinds(one), (ks) => ks.filter((k) => k === "ejected").length);

describe("a sync's ending and a snapshot behind it", () => {
  it.effect("syncEndingLagAsMain", () => {
    const { run, gate } = held();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        gate.refusing = true;
        // The next snapshot shows PR 1 as it is just before the ejection's trigger removal lands:
        // the failed label on, the trigger still on.
        let frozen = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!frozen && name === "removeLabel" && args[2] === TRIGGER) {
              frozen = true;
              run.gh.state.freeze(one, 1);
            }
          });
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* ejections(run)).toBe(1);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        // The lagging read is acted on: the ejection is decided and recorded again.
        expect(yield* ejections(run)).toBe(2);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
      run.layer,
    );
  });

  it.effect("syncEndingLagAsMain: a fork stack's ejection, whole", () =>
    Effect.gen(function* () {
      const scenario = scenarios.find((s) => s.name === "aForkStackIsEjectedWhole");
      if (scenario === undefined) throw new Error("no fork stack scenario");
      let frozen = false;
      const played = yield* play(scenario, (run) => {
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (frozen || name !== "removeLabel" || args[1] !== 1 || args[2] !== TRIGGER) return;
            frozen = true;
            run.gh.state.freeze(1, 1);
            run.gh.state.freeze(2, 1);
          });
      });
      expect(frozen).toBe(true);
      const ejected = played.outcome.events.filter(([, k]) => k === "ejected").map(([n]) => n);
      expect(ejected).toEqual([1, 2, 1, 2]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("syncEndingLagAsMain: a drop repeats the same way", () => {
    // A fork labeled with no way to pin its labelling is dropped at once.
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addForkPr(one);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        let frozen = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!frozen && name === "removeLabel" && args[2] === TRIGGER) {
              frozen = true;
              run.gh.state.freeze(one, 1);
            }
          });
        yield* run.tick();
        expect(yield* run.kinds(one)).toEqual(["unpinned"]);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.kinds(one)).toEqual(["unpinned", "unpinned"]);
        expect(run.labels(1)).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("a merge a snapshot still shows open and labeled is recorded once", () => {
    // The queue remembers its merge, with the exit, and no read takes the PR in a lane meanwhile.
    const run = Run.new(new Fake((s) => s.addPr(one)));
    return Effect.provide(
      Effect.gen(function* () {
        let frozen = false;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (!frozen && name === "merge") {
              frozen = true;
              run.gh.state.freeze(one, 3);
            }
          });
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        for (let i = 0; i < 3; i++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
        }
        expect(frozen).toBe(true);
        // Nothing after the merge: no read takes the PR again, to cancel it or merge it again.
        expect(yield* run.kinds(one)).toEqual(["enqueued", "rebasing", "published", "merged"]);
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  });

  it.effect("a PR labeled again on the head it was ejected at is judged again", () => {
    const { run, gate } = held();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        gate.refusing = true;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* ejections(run)).toBe(1);
        const [first] = yield* run.exitIds();
        // A person puts the trigger back, with no push; billing still cannot be checked.
        run.gh.state.pr(one).labels = [...run.gh.state.pr(one).labels, TRIGGER];
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* ejections(run)).toBe(2);
        const ids = yield* run.exitIds();
        expect(ids).toHaveLength(2);
        expect(ids[0]).toEqual(first);
        expect(ids[1]?.[1], "the second ejection has a new id").not.toBe(first?.[1]);
        // Today the label put back is not recorded as an enqueue of its own: the PR is judged and
        // ejected again straight from what the snapshot shows.
        expect(yield* run.kinds(one)).toEqual(["enqueued", "held", "ejected", "ejected"]);
      }),
      run.layer,
    );
  });
});
