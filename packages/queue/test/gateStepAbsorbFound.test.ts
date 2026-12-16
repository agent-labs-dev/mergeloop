import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GitHub } from "@mergeloop/github";
import { Pending } from "@mergeloop/queue";
import * as Effect from "effect/Effect";

const pr = (n: number) => n as PrNumber;

describe("F7-522-2: Pending.absorb and Pending.showNow uphold the gate step rule", () => {
  it.effect("absorbReplacesAfterCommitEvenWhenDecisionKeyIsUnchanged", () =>
    Effect.gen(function* () {
      const p1 = new Pending("k1", 100);
      const p2 = new Pending("k2", 100);
      const shown: Array<string> = [];
      p1.gate.decide(pr(1), "k");
      p1.gate.afterCommit(
        [pr(1)],
        Effect.sync(() => void shown.push("pass1")),
      );
      p2.gate.decide(pr(1), "k");
      p2.gate.afterCommit(
        [pr(1)],
        Effect.sync(() => void shown.push("hold2")),
      );
      p1.absorb(p2);
      const after = (p1 as unknown as { after: Array<{ write: Effect.Effect<void> }> }).after;
      for (const a of after) yield* a.write;
      expect(shown).toEqual(["hold2"]);
    }),
  );

  it.effect("showNowRefusesAMultiPrWriteWhenAnotherOfItsPrsHasPendingRows", () =>
    Effect.gen(function* () {
      const p = new Pending("k3", 100);
      p.gate.decide(pr(2), "k2");
      p.gate.writeRows(pr(2), Effect.void);
      p.gate.afterCommit([pr(1), pr(2)], Effect.void);
      const res = yield* Effect.exit(
        p.showNow([pr(1)]).pipe(Effect.provideService(GitHub, {} as never)),
      );
      expect(res._tag).toBe("Failure");
    }),
  );

  it.effect("showNowRefusesWhenAnAskedPrHasPendingRowsEvenOutsideMatchedAfterWrite", () =>
    Effect.gen(function* () {
      const p = new Pending("k4", 100);
      p.gate.decide(pr(1), "k1");
      p.gate.afterCommit([pr(1)], Effect.void);
      p.gate.decide(pr(2), "k2");
      p.gate.writeRows(pr(2), Effect.void);
      const res = yield* Effect.exit(
        p.showNow([pr(1), pr(2)]).pipe(Effect.provideService(GitHub, {} as never)),
      );
      expect(res._tag).toBe("Failure");
    }),
  );
});
