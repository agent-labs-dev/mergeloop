import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GitHub } from "@mergeloop/github";
import { Queue } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { REPO, Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F11-551-2: a short (<20) window whose totalCount exceeds its length is inconsistent", () => {
  it.effect("doesNotShiftOldEventsForwardOrDoubleBillWhenTotalCountExceedsShortWindow", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(pr(1));
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
      }),
    );
    let billed = 0;
    run.billing = {
      gate: () => Effect.succeedNone,
      queued: () =>
        Effect.sync(() => {
          billed += 1;
        }),
    };
    let skewOnce = false;
    const wrapped = Layer.fresh(
      Queue.layer(REPO).pipe(
        Layer.provide(
          Layer.effect(
            GitHub,
            Effect.map(GitHub, (gh) =>
              GitHub.of({
                ...gh,
                pullRequest: (repo, n) =>
                  Effect.map(gh.pullRequest(repo, n), (p) => {
                    if (skewOnce && n === 1) {
                      skewOnce = false;
                      return { ...p, labelEvents: p.labelEvents.slice(0, 1), labelEventCount: 2 };
                    }
                    return p;
                  }),
              }),
            ),
          ),
        ),
      ),
    );
    return Effect.provide(
      Effect.provide(
        Effect.gen(function* () {
          const q = yield* Queue;
          run.onCall = (_, name, args) =>
            Effect.sync(() => {
              if (name === "addLabel" && args[1] === 1 && args[2] === FAILED) skewOnce = true;
            });
          yield* q.wake;
          yield* run.quiet(200);
          expect(billed).toBe(1);
        }),
        wrapped,
      ),
      run.layer,
    );
  });
});
