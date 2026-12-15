import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore, StoreError } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { asDecided, Reads } from "../src/Labels.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { REPO, Run } from "./support/Run.ts";

describe("the PR named by a failed label view read", () => {
  for (const call of ["labelEffects", "sawLabels"] as const) {
    it.effect(`namesThePrWhen_${call}_fails`, () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      return Effect.provide(
        Effect.gen(function* () {
          const q = yield* QueueStore;
          const failure = Effect.fail(new StoreError({ message: "down" }));
          const down = QueueStore.of({
            ...q,
            ...(call === "labelEffects" ? { labelEffects: failure } : { sawLabels: () => failure }),
          });
          const gh = yield* asDecided(run.gh.service(), new Reads()).pipe(
            Effect.provideService(QueueStore, down),
          );
          const error = yield* Effect.flip(gh.pullRequest(REPO, 1 as PrNumber)).pipe(
            Effect.provideService(QueueStore, down),
          );
          expect(error._tag).toBe("GitHubFailed");
          expect(error._tag === "GitHubFailed" && error.of).toBe(1);
        }),
        run.layer,
      );
    });
  }
});
