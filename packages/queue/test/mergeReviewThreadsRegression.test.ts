import { describe, expect, it } from "@effect/vitest";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { JobRun } from "../src/Run.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

describe("merge review threads regression", () => {
  it.effect("aThreadSeenByTheLastScreeningReadHoldsTheMerge", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let reads = 0;
    run.review = {
      hold: (_, __, heads) =>
        Effect.succeed(
          heads.some(([, , threads]) => threads > 0)
            ? Option.some({ kind: "unresolved_threads" as const, count: 1 })
            : Option.none(),
        ),
    };
    return Effect.provide(
      Effect.gen(function* () {
        const store = yield* QueueStore;
        run.onCall = (_, name) =>
          Effect.gen(function* () {
            if (name !== "pullRequest") return;
            const saved = Option.getOrUndefined(yield* store.run("main")) as JobRun | undefined;
            if (saved?.kind !== "job" || saved.waiting.kind !== "mergeAsk") return;
            reads += 1;
            // The job's screen, then mayMerge's first read, then its final PR read.
            if (reads === 3) run.gh.state.pr(1).unresolvedThreads = 1;
          });
        yield* run.tick();
        expect(reads).toBeGreaterThanOrEqual(3);
        expect(run.merged()).toEqual([]);
        // The lane shows the hold by its kind: `Held(UnresolvedThreads { count: 1 })`.
        expect((yield* run.lane())[0]?.[1]).toMatch(/unresolved/i);
      }),
      run.layer,
    );
  });
});
