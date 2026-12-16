// An ejection reads nothing that can fail: what it cannot read again it records as the tick last
// knew it, as the Rust's (`queue.rs`, its job's ejection at the error bound).
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("an ejection whose read of its stack fails", () => {
  it.effect("ejectsTheStackAsTheTickLastKnewIt", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
      }),
    );
    let started = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "checks") started = true;
        if (started && name === "stackLayers") run.gh.state.failNext.push("stackLayers");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.kinds(pr(1)), (k) => k.includes("ejected")),
          300,
        );
        expect(yield* run.kinds(pr(2))).toContain("ejected");
      }),
      run.layer,
    );
  });
});
