// Main's own fault, pinned as an expected failure until it is fixed: a fork's own read failing in
// the sync fails its trunk's tick.
// A fix would have to hold out only that fork's PR for the tick and let its trunk's other PRs go
// on.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("a fork PR whose forkBlock read fails persistently in syncLane", () => {
  it.effect.fails("doesNotStarveHealthyPrsOnTheSameTrunk", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addForkPr(pr(1));
        s.addPr(pr(2));
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      }),
    ).withForksLabeled();
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "changesMatching" && args[1] === 1) {
          run.gh.state.failNext.push("changesMatching");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        const t0 = yield* Clock.currentTimeMillis;
        yield* run.alarms(
          Effect.map(
            Clock.currentTimeMillis,
            (now) => now - t0 >= 60 * MIN || run.merged().includes(pr(2)),
          ),
          500,
        );
        expect(run.merged()).toContain(2);
      }),
      run.layer,
    );
  });
});
