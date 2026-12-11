import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { DEQUEUE_CHUNK } from "../src/Loop.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

// A sync lets `DEQUEUE_CHUNK` PRs go and keeps the rest a sync longer. One kept that way is on
// its way out: the tick that kept it starts nothing for it, and commits the ones that left.
describe("a leaver past a sync's share", () => {
  for (const active of [false, true]) {
    it.effect(`is not picked while it waits to leave${active ? ", active or not" : ""}`, () => {
      const numbers = Array.from({ length: DEQUEUE_CHUNK + 1 }, (_, i) => (i + 1) as PrNumber);
      const run = Run.new(
        new Fake((s) => {
          for (const number of numbers) {
            s.addPr(number);
            s.pr(number).labels = [];
          }
        }),
      );
      return Effect.gen(function* () {
        const [waiting] = Lane.sync(
          Lane.emptyLane,
          numbers.map((number) => ({
            number,
            priority: false,
            hold: Option.none(),
            summary: Lane.emptyPrSummary,
            layers: [],
            pin: Option.none(),
            labeled: [],
          })),
        );
        const deferred = (DEQUEUE_CHUNK + 1) as PrNumber;
        const lane = active ? Lane.activate(waiting, deferred) : waiting;
        const store = yield* RepoStore;
        yield* seed(store.transaction(store.saveLane("main", lane)));

        const first = yield* run.tryTick();
        expect(Result.isSuccess(first)).toBe(true);
        expect((yield* run.exits()).length).toBe(DEQUEUE_CHUNK);
        expect(yield* run.laneInto("main")).toEqual(Option.some([deferred]));

        yield* run.tick();
        expect((yield* run.exits()).length).toBe(numbers.length);
        expect(yield* run.laneInto("main")).toEqual(Option.some([]));
        expect(run.rebase.started).toEqual([]);
      }).pipe(Effect.provide(run.layer));
    });
  }
});
