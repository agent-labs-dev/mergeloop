import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { restackRef } from "../src/stack.ts";
import { C1, ID, out, stack, world } from "./stackWorld.ts";

describe("a stack switched off after an interrupted ref creation", () => {
  it.effect("deletes a ref GitHub created before its completion was recorded", () =>
    Effect.gen(function* () {
      const w = world();
      const ref = restackRef(ID, 1);
      yield* w.run.begin(stack());
      // GitHub creates the delivered layer's ref, but the step dies before `made` is written.
      w.killWhen((what) => what === `create ${ref}`);
      const interrupted = yield* Effect.exit(w.deliver(1, out(C1)));
      expect(Exit.isFailure(interrupted)).toBe(true);
      expect(w.refs.get(ref)).toBe(C1);
      expect(w.records.get(ID)?.refs.owed).toContainEqual({ ref, sha: C1, made: false });

      w.switched(false);
      yield* w.run.sweep(ID);
      expect(w.finished).toHaveLength(1);
      expect(yield* w.owing).toEqual([]);
      expect(w.restacks()).toEqual([]);
    }),
  );
});
