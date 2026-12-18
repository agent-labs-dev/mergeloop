// What a requester's tests start a real runner with (`@mergeloop/sandbox/testing`): real runners in
// memory, one per key, and a job brought to a told result of each kind: done with its output,
// failed as its program says, cancelled, and lost.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as D from "../src/delivered.ts";
import { type Real, realRunners, requestOf, toCancelled, toDone, toLost } from "../src/testing.ts";

/** A review started on the runner of key `k`. */
const started = (w: ReturnType<typeof realRunners>, k: string, handed?: D.Handed) =>
  Effect.gen(function* () {
    const request = requestOf("review", { requesterId: k });
    if (handed !== undefined) w.programs.set(k, handed);
    const runner = yield* w.runners(k);
    expect((yield* runner.start(request))._tag).toBe("Accepted");
    return w.real.get(k) as Real;
  });

const delivered = (t: unknown) => (t as { delivered: D.Delivered }).delivered;

describe("a requester's real runners", () => {
  it.effect("are one for each key, kept", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const a = yield* w.runners("a");
      expect(yield* w.runners("a")).toBe(a);
      yield* w.runners("b");
      expect(w.keys()).toEqual(["a", "b"]);
      expect(w.last()).toBe(w.real.get("b"));
    }),
  );

  it.effect("bring a job to done, telling what its program handed back", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const output = { summary: "Nothing holds it.", findings: [] };
      const handed = {
        result: { outcome: { type: "done" as const }, events: [] },
        review: output,
      } as D.Handed;
      const real = yield* started(w, "done", handed);
      const t = yield* toDone(real);
      expect(t._tag).toBe("Delivered");
      expect(delivered(t)).toMatchObject({ ending: { _tag: "Output" }, review: output });
    }),
  );

  it.effect("bring a job to failed, as its program says", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const handed = {
        result: { outcome: { type: "failed" as const, reason: "it broke" }, events: [] },
      } as D.Handed;
      const real = yield* started(w, "failed", handed);
      expect(delivered(yield* toDone(real))).toMatchObject({
        ending: { _tag: "Failure", failure: "Unfinished", reason: "it broke" },
      });
    }),
  );

  it.effect("bring a job to cancelled", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const real = yield* started(w, "cancelled");
      expect(delivered(yield* toCancelled(real))).toMatchObject({
        ending: { _tag: "Failure", failure: "Cancelled" },
      });
    }),
  );

  it.effect("bring a job to lost: its container gone after it had its spec", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const real = yield* started(w, "lost");
      expect(delivered(yield* toLost(real))).toMatchObject({
        ending: { _tag: "Failure", failure: "Lost" },
      });
    }),
  );
});
