import { describe, expect, it } from "@effect/vitest";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { Stores, T0 } from "./support.ts";

describe("F10-551-4: QueueStore.settle respects Durable Object SQLite's 100-parameter limit", () => {
  it.effect("settles100OrMoreLabelWritesWithinDurableObjectLimits", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const seqs: Array<number> = [];
      for (let i = 1; i <= 100; i++) {
        yield* q.enqueue(
          {
            pr: i,
            op: { op: "label", pr: i, change: "remove", label: "mergeloop" },
            label: { decided: T0, after: 0 },
          },
          T0,
        );
        seqs.push(i);
      }
      yield* q.settle(seqs, T0 + 1);
      expect((yield* q.labelEffects).every((e) => e.settled._tag === "Some")).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );
});
