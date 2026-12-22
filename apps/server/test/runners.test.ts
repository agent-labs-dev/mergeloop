// The sandbox's switch as the running Worker reads it back: on for exactly `true`, else off.
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  REVIEW_SWITCH,
  reviewSwitchAtRuntime,
  runnersFor,
  SANDBOX_SWITCH,
  sandboxSwitchAtRuntime,
} from "../src/Runners.ts";

const read = (env: Record<string, string>) =>
  sandboxSwitchAtRuntime.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
  );

describe("the sandbox's switch, running", () => {
  it.effect("is on for exactly true, and off unset or for anything else", () =>
    Effect.gen(function* () {
      expect(yield* read({ [SANDBOX_SWITCH]: "true" })).toBe(true);
      expect(yield* read({})).toBe(false);
      for (const v of ["false", "TRUE", "1", "yes", " true", ""])
        expect(yield* read({ [SANDBOX_SWITCH]: v }), JSON.stringify(v)).toBe(false);
    }),
  );
});

describe("the review's switch, running", () => {
  it.effect("is on for exactly true, and off unset or for anything else", () =>
    Effect.gen(function* () {
      const read = (env: Record<string, string>) =>
        reviewSwitchAtRuntime.pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
        );
      expect(REVIEW_SWITCH).toBe("MERGELOOP_REVIEW");
      expect(yield* read({ [REVIEW_SWITCH]: "true" })).toBe(true);
      expect(yield* read({})).toBe(false);
      for (const v of ["false", "TRUE", "1", "yes", " true", ""])
        expect(yield* read({ [REVIEW_SWITCH]: v }), JSON.stringify(v)).toBe(false);
      // Apart from the sandbox's: one on is not the other.
      expect(yield* read({ [SANDBOX_SWITCH]: "true" })).toBe(false);
    }),
  );
});

describe("the runners a repo's alarm asks for jobs", () => {
  it("are the stack's, only with the switch on and no dev stack's fakes", () => {
    const bound = Option.some("runners");
    expect(runnersFor(true, bound, false)).toEqual(bound);
    expect(Option.isNone(runnersFor(false, bound, false))).toBe(true);
    expect(Option.isNone(runnersFor(true, bound, true))).toBe(true);
    expect(Option.isNone(runnersFor(true, Option.none(), false))).toBe(true);
  });
});
