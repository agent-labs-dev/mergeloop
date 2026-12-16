import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("a waiting PR that had one transient read glitch 30 minutes earlier", () => {
  it.effect("isNotImmediatelyEjectedOnASingleLaterGlitch", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    run.at(1 * MIN, (s) => void s.miscounted.set(pr(2), 1_000_000));
    run.at(2 * MIN, (s) => void s.miscounted.delete(pr(2)));
    run.at(32 * MIN, (s) => void s.miscounted.set(pr(2), 1_000_000));
    run.at(33 * MIN, (s) => void s.miscounted.delete(pr(2)));
    run.at(35 * MIN, (s) => {
      s.checks = new Map([["ci", "Passed"]]);
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.exits(), (es) => es.some(([n]) => n === 2)),
          600,
        );
        const exits2 = (yield* run.exits()).filter(([n]) => n === 2);
        expect(exits2.map(([, o]) => o)).toEqual(["merged"]);
      }),
      run.layer,
    );
  });
});
