import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("an unqueued fork PR whose pullHead keeps failing", () => {
  it.effect("doesNotAppendUnboundedSetAsideEventsEveryTick", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addForkPr(pr(1));
        s.addPr(pr(2));
      }),
    ).withForksLabeled();
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "pullHead" && args[1] === 1) {
          run.gh.state.failNext.push("pullHead");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        const t0 = yield* Clock.currentTimeMillis;
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (now) => now - t0 >= 60 * MIN),
          400,
        );
        const setAsides = (yield* run.kinds(pr(1))).filter((k) => k === "set-aside").length;
        expect(setAsides).toBeLessThan(10);
      }),
      run.layer,
    );
  });
});
