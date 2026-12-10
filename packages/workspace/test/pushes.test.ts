// The commits MergeLoop made for its own branches: known for the branch and repo recorded, and for
// no other; folded by ASCII case as GitHub compares names; the oldest gone past `KEPT`.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { KEPT, Pushes } from "../src/Pushes.ts";
import { name } from "./fixtures.ts";
import { exec, Services, T0 } from "./support.ts";

describe("Pushes", () => {
  it.effect("a commit is MergeLoop's for the branch and repo it was recorded for, only", () =>
    Effect.gen(function* () {
      const p = yield* Pushes;
      yield* p.record(1, name("o/r"), "mergeloop/config", "c1", T0);
      expect(yield* p.made(1, name("o/r"), "mergeloop/config", "c1")).toBe(true);
      expect(yield* p.made(1, name("O/R"), "mergeloop/config", "c1")).toBe(true);
      // Another branch of the repo, another repo, another installation: none.
      expect(yield* p.made(1, name("o/r"), "mergeloop/skill", "c1")).toBe(false);
      expect(yield* p.made(1, name("o/other"), "mergeloop/config", "c1")).toBe(false);
      expect(yield* p.made(2, name("o/r"), "mergeloop/config", "c1")).toBe(false);
      expect(yield* p.made(1, name("o/r"), "mergeloop/config", "c2")).toBe(false);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("a branch keeps its newest `KEPT`, and recording one again is no second row", () =>
    Effect.gen(function* () {
      const p = yield* Pushes;
      for (let i = 0; i < KEPT + 5; i++) {
        yield* p.record(1, name("o/r"), "mergeloop/config", `c${i}`, T0 + i);
      }
      yield* p.record(1, name("o/r"), "mergeloop/skill", "s0", T0);
      yield* p.record(1, name("o/r"), "mergeloop/config", `c${KEPT + 4}`, T0 + 100);
      const rows = yield* exec(
        "SELECT branch, COUNT(*) AS n FROM pushed_commits GROUP BY branch ORDER BY branch",
      );
      expect(rows).toEqual([
        { branch: "mergeloop/config", n: KEPT },
        { branch: "mergeloop/skill", n: 1 },
      ]);
      expect(yield* p.made(1, name("o/r"), "mergeloop/config", "c0")).toBe(false);
      expect(yield* p.made(1, name("o/r"), "mergeloop/config", "c5")).toBe(true);
      expect(yield* p.made(1, name("o/r"), "mergeloop/skill", "s0")).toBe(true);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("a value past its cap is refused, nothing written", () =>
    Effect.gen(function* () {
      const p = yield* Pushes;
      const e = yield* Effect.flip(p.record(1, name("o/r"), "b".repeat(300), "c1", T0));
      expect(e).toMatchObject({ _tag: "StoreError" });
      expect(yield* exec("SELECT COUNT(*) AS n FROM pushed_commits")).toEqual([{ n: 0 }]);
    }).pipe(Effect.provide(Services)),
  );
});
