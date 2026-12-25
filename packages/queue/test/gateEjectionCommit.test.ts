import { expect, it } from "@effect/vitest";
import { BillingUnavailable, NotPorted, ReviewUnavailable } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

for (const later of ["reviewRead", "billingCount"] as const) {
  it.effect(`keepsTheEjectionWhenALaterUnits${later}Fails`, () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
      }),
    );
    let down = true;
    run.review = {
      hold: (_, __, heads) =>
        heads.some(([n]) => n === 1)
          ? Effect.fail(new NotPorted({ feature: "review", where: "this deployment" }))
          : down && later === "reviewRead"
            ? Effect.fail(new ReviewUnavailable({ reason: "read review is down" }))
            : Effect.succeedNone,
    };
    run.billing = {
      gate: () => Effect.succeedNone,
      queued: () =>
        down && later === "billingCount"
          ? Effect.fail(new BillingUnavailable({ reason: "count is down" }))
          : Effect.void,
      jobStarted: () => Effect.void,
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tryTick();
        down = false;
        for (let i = 0; i < 4; i++) {
          yield* run.tryTick();
          yield* TestClock.adjust(Duration.minutes(1));
        }
        expect(run.merged()).toEqual([2]);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.commentsOn(1).filter((c) => c.startsWith("Ejected:"))).toHaveLength(1);
        expect(yield* run.kinds(1)).toContain("ejected");
      }),
      run.layer,
    );
  });
}
