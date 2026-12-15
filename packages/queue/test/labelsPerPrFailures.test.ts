// Every failure out of a per-PR operation of the label view names its PR, wherever in it it arose
// (`GitHubFailed.of`). Generated: each call inside each per-PR read, GitHub's or the store's,
// failing: the read fails naming PR 1.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GitHub, type GitHubError, GitHubFailed } from "@mergeloop/github";
import { QueueStore, StoreError } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { asDecided, Reads } from "../src/Labels.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { REPO, Run } from "./support/Run.ts";

const pr = 1 as PrNumber;
const down = new StoreError({ message: "down" });

describe("a failure inside a read of one PR", () => {
  // The read of a PR through the view, and the store's calls it makes.
  for (const call of [
    "pullRequest",
    "labelEffects",
    "labelReads",
    "settle",
    "sawLabels",
  ] as const) {
    it.effect(`namesThePrWhen_${call}_fails`, () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      return Effect.provide(
        Effect.gen(function* () {
          const q = yield* QueueStore;
          const store =
            call === "labelEffects"
              ? QueueStore.of({ ...q, labelEffects: Effect.fail(down) })
              : call === "labelReads"
                ? QueueStore.of({ ...q, labelReads: () => Effect.fail(down) })
                : call === "settle"
                  ? QueueStore.of({ ...q, settle: () => Effect.fail(down) })
                  : call === "sawLabels"
                    ? QueueStore.of({ ...q, sawLabels: () => Effect.fail(down) })
                    : q;
          const base = run.gh.service();
          const gh =
            call === "pullRequest"
              ? GitHub.of({
                  ...base,
                  pullRequest: () => Effect.fail(new GitHubFailed({ reason: "502" })),
                })
              : base;
          const view = yield* asDecided(gh, new Reads()).pipe(
            Effect.provideService(QueueStore, store),
          );
          const e = yield* Effect.flip(view.pullRequest(REPO, pr)).pipe(
            Effect.provideService(QueueStore, store),
          );
          expect(e).toMatchObject({ _tag: "GitHubFailed", of: 1 });
        }),
        run.layer,
      );
    });
  }

  // Every other read of one PR the view wraps.
  const ONE: ReadonlyArray<
    readonly [string, (gh: GitHub["Service"]) => Effect.Effect<unknown, GitHubError>]
  > = [
    ["labelHistory", (gh) => gh.labelHistory(REPO, pr, 30)],
    ["pullHead", (gh) => gh.pullHead(REPO, pr)],
    ["stackLayers", (gh) => gh.stackLayers(REPO, pr)],
    ["mergedAs", (gh) => gh.mergedAs(REPO, pr, "h")],
    ["unresolvedThreads", (gh) => gh.unresolvedThreads(REPO, pr)],
    ["fixesUsed", (gh) => gh.fixesUsed(REPO, pr)],
  ];
  for (const [call, use] of ONE) {
    it.effect(`namesThePrWhen_${call}_fails`, () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      return Effect.provide(
        Effect.gen(function* () {
          const gh = GitHub.of({
            ...run.gh.service(),
            [call]: () => Effect.fail(new GitHubFailed({ reason: "502" })),
          } as GitHub["Service"]);
          const e = yield* Effect.flip(use(yield* asDecided(gh, new Reads())));
          expect(e).toMatchObject({ _tag: "GitHubFailed", of: 1 });
        }),
        run.layer,
      );
    });
  }
});
