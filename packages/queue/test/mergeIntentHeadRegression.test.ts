import { describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

describe("merge intent head regression", () => {
  for (const when of ["skippingRebase", "afterPublish"] as const) {
    it.effect(`aPushEventuallyMergesTheNewHead_${when}`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          if (when === "skippingRebase") s.behind.push("pr-1-v0");
          s.required = ["ci"];
        }),
      );
      if (when === "skippingRebase") {
        // The old head's checks pass, then the branch moves before its heads are saved.
        run.gh.andThen((s) => s.push(1, "author-push"));
      } else {
        let pushed = false;
        run.rebase.custom = (job, gh) => {
          const result = run.rebase.rebase(job, job.task === "rebase" ? job.conflicts : "leave");
          // A push after publication, before the queue consumes the sandbox's result.
          if (!pushed) {
            gh.state.push(1, "author-push");
            pushed = true;
          }
          return { result };
        };
      }
      return Effect.provide(
        Effect.gen(function* () {
          const start = yield* Clock.currentTimeMillis;
          yield* run.entry((yield* Queue).wake);
          yield* run.alarms(
            Effect.gen(function* () {
              return run.merged().length > 0 || (yield* Clock.currentTimeMillis) - start >= 60_000;
            }),
          );
          expect(run.merged(), JSON.stringify(yield* run.events())).toEqual([1]);
          expect(run.gh.state.mergedHeads.at(-1)?.[1]).toBe(run.gh.state.head(1));
        }),
        run.layer,
      );
    });
  }
});
