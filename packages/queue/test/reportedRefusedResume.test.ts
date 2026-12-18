import { expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { NotPorted } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

it.effect("resumeMergeRefusedOnPrivacyFlipDoesNotStartPublicJobBeforeEjecting", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
    }),
  );
  const started: Array<readonly [boolean, string]> = [];
  run.billing = {
    gate: (isPrivate) =>
      isPrivate
        ? Effect.fail(new NotPorted({ feature: "billing", where: "test" }))
        : Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (isPrivate, id) =>
      Effect.sync(() => {
        started.push([isPrivate, id]);
      }),
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  let snapshots = 0;
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (name === "snapshot") {
        snapshots += 1;
        if (snapshots === 2) run.gh.state.private = true;
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const [synced] = Lane.sync(Lane.emptyLane, [
        {
          number: 1,
          priority: false,
          hold: Option.none(),
          summary: Lane.emptyPrSummary,
          layers: [],
          pin: Option.none(),
          labeled: [],
        },
      ]);
      yield* seed(
        store.transaction(
          Effect.gen(function* () {
            yield* store.record(1, "enqueued", "added to the queue", 0);
            yield* store.saveLane("main", {
              ...Lane.activate(synced, 1),
              merging: Option.some({ number: 1, prs: [1], top: 1, head: "pr-1-v0" }),
            });
          }),
        ),
      );
      yield* run.webhook();
      yield* run.quiet();
      expect(started).toEqual([]);
    }),
    run.layer,
  );
});
