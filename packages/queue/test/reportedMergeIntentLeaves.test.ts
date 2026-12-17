// A cut ending replayed takes its entry's merge intent out with the entry: a fork merged outside
// before the replay gets one word of it, never a second "Merged as".
import { expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

it.effect("finishMarksClearsMergeIntentOfRemovedEntry", () => {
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
  let cut = false;
  let acted = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (!cut && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
        cut = true;
        run.fault = { at: n, when: "after" };
      } else if (cut && !acted && run.evictions > 0) {
        acted = true;
        run.gh.state.pr(1).state = "MERGED";
        run.gh.state.mergeCommits.set(1 as PrNumber, "ext-sha-1");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const [synced] = Lane.sync(Lane.emptyLane, [
        {
          number: 1 as PrNumber,
          priority: false,
          hold: Option.none(),
          summary: Lane.emptyPrSummary,
          layers: [],
          pin: Option.some("pr-1-v0"),
          labeled: [],
        },
      ]);
      yield* seed(
        store.transaction(
          Effect.gen(function* () {
            yield* store.record(1 as PrNumber, "enqueued", "added to the queue", 0);
            yield* store.setLabelHead(1 as PrNumber, TRIGGER, "pr-1-v0", 20_000);
            yield* store.saveLane("main", {
              ...Lane.activate(synced, 1 as PrNumber),
              merging: Option.some({
                number: 1 as PrNumber,
                prs: [1 as PrNumber],
                top: 1 as PrNumber,
                head: "pr-1-v0",
              }),
            });
          }),
        ),
      );
      yield* TestClock.setTime(60_000);
      yield* run.tryTick();
      // Changed: a resume that screened leaves the unit to the next tick's sync, which drops it.
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect(acted).toBe(true);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect(run.commentsOn(1).some((c) => c.startsWith("Merged as "))).toBe(false);
      // Nothing of the merge stays in the lane, for a labelling later to resume.
      const lanes = yield* store.lanes;
      expect(lanes.map((l) => Option.getOrNull(l.lane.merging))).toEqual(lanes.map(() => null));
    }),
    run.layer,
  );
});
