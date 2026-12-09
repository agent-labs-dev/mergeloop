// The scan, and the `Rereads` port. Not in the Rust suite: the Rust's loop read every installation
// every pass and kept no place.
import { describe, expect, it } from "@effect/vitest";
import { Rereads, RereadUnavailable } from "@mergeloop/webhooks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { ask, rereads } from "../src/ask.ts";
import { drain } from "../src/drain.ts";
import { scan } from "../src/scan.ts";
import { Db, exec, T0 } from "./support/db.ts";
import { harness } from "./support/harness.ts";

describe("scan", () => {
  it.effect("aScanAsksForEveryListedInstallationAPageAtATimeAndKeepsItsPlace", () =>
    Effect.gen(function* () {
      const h = harness();
      for (let n = 1; n <= 5; n++) h.install(h.account(`o${n}`).id, n);
      // The fake's pages hold two. The second page's read is rate limited.
      const first = yield* h.scan({ rateLimitAt: 1 });
      expect(first.listed).toBe(2);
      expect(Option.isSome(first.rateLimitedUntil)).toBe(true);
      expect(yield* h.asks()).toEqual(["1/0", "2/0"]);
      expect(yield* exec("SELECT next_page FROM reread_scan")).toEqual([{ next_page: 2 }]);
      // The next starts there, and at the last page wraps.
      const second = yield* h.scan();
      expect(second.wrapped).toBe(true);
      expect(second.listed).toBe(3);
      expect(yield* h.asks()).toEqual(["1/0", "2/0", "3/0", "4/0", "5/0"]);
      expect(yield* exec("SELECT next_page FROM reread_scan")).toEqual([{ next_page: 1 }]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aScanAsksForEveryKnownInstallationSoOneGoneIsFound", () =>
    Effect.gen(function* () {
      const h = harness();
      h.install(h.account("o").id, 1);
      // Installation 9 is known (its secret) but GitHub no longer lists it.
      yield* h.secret(9);
      yield* h.scan();
      expect(yield* h.asks()).toEqual(["1/0", "9/0"]);
      yield* h.drain();
      expect(yield* h.secrets()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aScanStopsAtItsBudgetAndFailsTypedOnAnotherFailure", () =>
    Effect.gen(function* () {
      const h = harness();
      for (let n = 1; n <= 5; n++) h.install(h.account(`o${n}`).id, n);
      const spent = yield* h.scan({}, 1);
      expect(spent.budgetSpent).toBe(true);
      expect(spent.requests).toBe(1);
      expect(yield* exec("SELECT next_page FROM reread_scan")).toEqual([{ next_page: 2 }]);
      const e = yield* Effect.flip(h.scan({ failAt: 0 }));
      expect(e._tag).toBe("ScanFailed");
      expect(yield* exec("SELECT next_page FROM reread_scan")).toEqual([{ next_page: 2 }]);
    }).pipe(Effect.provide(Db)),
  );

  // `scan` and `drain` read the time once, from `Clock`.
  it.effect("scanAndDrainReadTheTimeFromTheClock", () =>
    Effect.gen(function* () {
      const h = harness();
      h.install(h.account("o").id, 1);
      yield* TestClock.setTime(T0);
      yield* Effect.provide(scan, h.gh);
      expect(yield* exec("SELECT due_at FROM reread_asks")).toEqual([{ due_at: T0 }]);
      yield* TestClock.setTime(T0 + 5);
      const drained = yield* Effect.provide(drain, h.gh);
      expect(drained.written).toBe(1);
      expect(yield* exec("SELECT updated_at FROM workspaces")).toEqual([{ updated_at: T0 + 5 }]);
    }).pipe(Effect.provide(Db)),
  );
});

describe("ask", () => {
  it.effect("theWebhooksAsksAreKeptAsASet", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const port = yield* Effect.provide(Rereads, rereads);
      yield* port.ask([
        { kind: "installation", installationId: 7 },
        { kind: "repository", installationId: 7, repoId: 42 },
        { kind: "repository", installationId: 7, repoId: 42 },
      ]);
      expect(
        yield* exec(
          "SELECT installation AS i, repository AS r, gen, due_at AS due FROM reread_asks ORDER BY 1, 2",
        ),
      ).toEqual([
        { i: 7, r: 0, gen: 0, due: T0 },
        { i: 7, r: 42, gen: 1, due: T0 },
      ]);
      // More than one statement takes: each part kept.
      const many = Array.from({ length: 1500 }, (_, n) => ({
        kind: "repository" as const,
        installationId: 8,
        repoId: n + 1,
      }));
      yield* ask(many);
      expect(yield* exec("SELECT count(*) AS n FROM reread_asks WHERE installation = 8")).toEqual([
        { n: 1500 },
      ]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("anAskTheStoreCannotKeepFailsAsUnavailable", () =>
    Effect.gen(function* () {
      yield* exec("DROP TABLE reread_asks");
      const e = yield* Effect.flip(ask([{ kind: "installation", installationId: 7 }]));
      expect(e).toBeInstanceOf(RereadUnavailable);
      const viaPort = yield* Effect.flip(
        Effect.flatMap(Effect.provide(Rereads, rereads), (p) =>
          p.ask([{ kind: "installation", installationId: 7 }]),
        ),
      );
      expect(viaPort._tag).toBe("RereadUnavailable");
    }).pipe(Effect.provide(Db)),
  );
});
