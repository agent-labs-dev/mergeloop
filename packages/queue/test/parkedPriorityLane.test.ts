// As written by the queue's reviewer; expected to fail: it shows the commit checks' limit, that a store which cannot record an ending stops its lane.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a priority run whose ending keeps being set aside", () => {
  it.effect.fails("letsAnOrdinaryPrRunAfterThePriorityPrIsParked", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.pr(pr(1)).labels = [TRIGGER, `${TRIGGER}:priority`];
        s.addPr(pr(3));
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
      }),
    );
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "checks" && String(args[1]).startsWith("pr-3")) {
          run.gh.state.checksOn.set(String(args[1]), new Map([["ci", "Passed"]]));
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        run.defect.exits = (n) => (n === 1 ? 0 : 1);
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(
            run.kinds(pr(1)),
            (kinds) =>
              kinds.filter((kind) => kind === "parked").length >= 2 || run.merged().includes(pr(3)),
          ),
          600,
        );
        expect(yield* run.kinds(pr(1))).toContain("parked");
        expect(run.merged()).toContain(3);
      }),
      run.layer,
    );
  });
});
