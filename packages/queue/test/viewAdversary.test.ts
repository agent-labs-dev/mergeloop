// A sample of the adversary's runs (`support/viewAdversary.ts`); every kind runs in the sweeps.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { type Show, ShowLabels, shown } from "../src/Labels.ts";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { KINDS } from "./support/leavingModel.ts";
import { Run } from "./support/Run.ts";
import { adversaryCases } from "./support/viewAdversary.ts";

adversaryCases(
  Object.keys(KINDS).filter((_, i) => i % 4 === 0),
  [1],
);

describe("an overlay that shows the trigger GitHub does not", () => {
  // Queued, then GitHub shows the PR with the failed label and no trigger; the overlay shows the
  // trigger on it at every read. Its job never starts.
  it.effect("startsNoJobOfAQueuedPrWithoutIt", () => {
    const run = Run.new(new Fake((s) => s.addPr(1 as PrNumber)));
    let hold = true;
    run.review = {
      hold: () => (hold ? Effect.succeedSome({ kind: "reviewing" } as const) : Effect.succeedNone),
    };
    const always: Show = (pr, effects, read) => {
      const [view, settled] = shown(pr, effects, read);
      return [{ ...view, labels: [...new Set([...view.labels, TRIGGER])] }, settled];
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.kinds(1 as PrNumber)).toContain("enqueued");
        run.gh.state.pr(1 as PrNumber).labels = [FAILED];
        hold = false;
        yield* run.tick();
        yield* run.tick();
        expect(run.gh.writes("merge")).toEqual([]);
        expect(yield* QueueStore.use((q) => q.runs)).toEqual([]);
      }),
      run.layer,
    ).pipe(Effect.provideService(ShowLabels, always));
  });
});
