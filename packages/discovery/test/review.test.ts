// Round two of the review: each of its reproductions, as the test that must pass. Written first,
// against the code it found wrong.
import { describe, expect, it } from "@effect/vitest";
import { Discovered, GONE_GRACE_MS } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import { Db, exec, T0 } from "./support/db.ts";
import { FAILS, harness, on } from "./support/harness.ts";

const DAY = 24 * 3600_000;

describe("round two", () => {
  // Item 1: GitHub's 404 retires; it never deletes at once.
  it.effect("aMomentaryNotFoundDeletesNothing", () =>
    Effect.gen(function* () {
      const h = harness();
      for (const id of [100, 200, 300]) yield* h.secret(id);
      // GitHub knows none of them: another App's credentials, or a moment's 404.
      yield* h.scan();
      yield* h.drain();
      expect(yield* h.secrets()).toEqual([
        "installation:100",
        "installation:200",
        "installation:300",
      ]);
    }).pipe(Effect.provide(Db)),
  );

  // Item 3: one installation with many repository asks is one unit; the run goes on.
  it.effect("anInstallationWithAThousandRepositoryAsksDoesNotStopTheRun", () =>
    Effect.gen(function* () {
      const h = harness();
      const a = h.account("acme");
      h.install(a.id, 100);
      h.repo(a.id, "r1", { id: 1 });
      const d = yield* Discovered;
      yield* d.ask([{ installationId: 100, repoId: 0 }], T0);
      yield* d.ask(
        Array.from({ length: 1000 }, (_, i) => ({ installationId: 100, repoId: i + 1 })),
        T0,
      );
      const drained = yield* Effect.result(h.drain());
      expect(drained._tag).toBe("Success");
    }).pipe(Effect.provide(Db)),
  );

  // Item 3: a failing installation backs off its own ask alone; its healthy repository is read.
  it.effect("aFailingInstallationDoesNotHoldBackItsHealthyRepository", () =>
    Effect.gen(function* () {
      const h = harness();
      const a = h.account("bigorg");
      h.install(a.id, 100);
      const r = h.repo(a.id, "healthy", { config: false });
      yield* h.ask(100, 0, T0 - 10);
      yield* h.drain({}, {}, T0 - 10);
      // Its listing fails each time from now on; the repository's file comes.
      r.config = true;
      yield* h.ask(100, 0);
      yield* h.ask(100, r.id);
      h.inst(100).brokenListing = true;
      yield* h.drain(on("listing", FAILS));
      // The repository is read, in the same run, by its own read.
      expect(yield* h.live()).toEqual([`100/${r.id} bigorg/healthy +config`]);
      expect(yield* h.asks()).toEqual(["100/0 tries 1"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aTenantGoneLongEnoughIsForgottenOnlyAfterASecondSighting", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.secret(9);
      yield* h.ask(9);
      yield* h.drain();
      expect(yield* exec("SELECT count(*) AS n FROM secrets")).toEqual([{ n: 1 }]);
      // Its re-reads through the grace: the streak, then the deleting.
      yield* h.follow(T0 + GONE_GRACE_MS - 1);
      expect(yield* exec("SELECT count(*) AS n FROM secrets")).toEqual([{ n: 1 }]);
      yield* h.follow(T0 + 8 * DAY);
      expect(yield* exec("SELECT count(*) AS n FROM secrets")).toEqual([{ n: 0 }]);
    }).pipe(Effect.provide(Db)),
  );
});
