// The scan, and the `Rereads` port. Not in the Rust suite: the Rust's loop read every installation
// every pass and kept no place.
import { describe, expect, it } from "@effect/vitest";
import { Rereads, RereadUnavailable } from "@mergeloop/webhooks";
import { Discovered } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { ask, rereads } from "../src/ask.ts";
import { drain } from "../src/drain.ts";
import { scan } from "../src/scan.ts";
import { modelClock } from "./model/github.ts";
import { Db, exec, T0 } from "./support/db.ts";
import { FAILS, harness, on } from "./support/harness.ts";

const SMALL = { perPage: 2, maxListingPages: 3, configPerQuery: 2, appPerPage: 2 };

describe("scan", () => {
  it.effect("aScanAsksForEveryListedInstallationAPageAtATimeAndKeepsItsPlace", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      for (let n = 1; n <= 5; n++) h.install(h.account(`o${n}`).id, n);
      // Pages hold two. The second page's read is rate limited.
      let pages = 0;
      const first = yield* h.scan({
        at: (r) =>
          r.kind === "appPage" && ++pages === 2
            ? { status: 429, headers: { "retry-after": "60" } }
            : undefined,
      });
      expect(first.listed).toBe(2);
      expect(Option.isSome(first.rateLimitedUntil)).toBe(true);
      expect(yield* h.asks()).toEqual(["1/0", "2/0"]);
      expect(yield* exec("SELECT next_page FROM reread_scan")).toEqual([{ next_page: 2 }]);
      // The next starts there, and at the last page wraps.
      const second = yield* h.scan();
      expect(second.wrapped).toBe(true);
      expect(second.listed).toBe(3);
      expect(h.state.ledger.seen.map((r) => r.path)).toEqual([
        "/app/installations?per_page=2&page=2",
        "/app/installations?per_page=2&page=3",
      ]);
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
      const drained = yield* h.drain();
      expect(drained.retired).toBe(1);
      // Gone, not forgotten: its secret stays through the grace.
      expect(yield* h.secrets()).toEqual(["installation:9"]);
    }).pipe(Effect.provide(Db)),
  );

  // Item 5: the last page and the asks for every known installation are one batch.
  it.effect("aScanThatDiesAtItsLastPageLeavesItsPageAsItWas", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      for (let n = 1; n <= 3; n++) h.install(h.account(`o${n}`).id, n);
      yield* h.secret(9);
      yield* h.scan({}, 1);
      expect(yield* exec("SELECT next_page FROM reread_scan")).toEqual([{ next_page: 2 }]);
      const real = yield* Discovered;
      const dying = Layer.succeed(
        Discovered,
        Discovered.of({ ...real, askLast: () => Effect.die(new Error("the Worker died")) }),
      );
      yield* Effect.exit(Effect.provide(h.scan(), dying));
      // Neither its asks nor its page moved: the next scan reads the last page again.
      expect(yield* exec("SELECT next_page FROM reread_scan")).toEqual([{ next_page: 2 }]);
      yield* exec("UPDATE reread_runs SET held_until = 0");
      yield* h.scan({}, 100, T0 + 1);
      expect(yield* h.asks()).toEqual(["1/0", "2/0", "3/0", "9/0"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aScanStopsAtItsBudgetAndFailsTypedOnAnotherFailure", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      for (let n = 1; n <= 5; n++) h.install(h.account(`o${n}`).id, n);
      const spent = yield* h.scan({}, 1);
      expect(spent.budgetSpent).toBe(true);
      expect(spent.requests).toBe(1);
      expect(yield* exec("SELECT next_page FROM reread_scan")).toEqual([{ next_page: 2 }]);
      const e = yield* Effect.flip(h.scan(on("appPage", FAILS)));
      expect(e._tag).toBe("ScanFailed");
      expect(yield* exec("SELECT next_page FROM reread_scan")).toEqual([{ next_page: 2 }]);
      // It let the run go.
      expect(yield* exec("SELECT held_until FROM reread_runs")).toEqual([{ held_until: 0 }]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aScanHeldByAnotherDoesNothing", () =>
    Effect.gen(function* () {
      const h = harness();
      h.install(h.account("o").id, 1);
      yield* Discovered.use((d) => d.hold("other", 42, T0, T0 + 1000));
      const scanned = yield* h.scan();
      expect(scanned.held).toBe(true);
      expect(h.state.ledger.seen).toEqual([]);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // `scan` and `drain` read the time once, from `Clock`.
  it.effect("scanAndDrainReadTheTimeFromTheClock", () =>
    Effect.gen(function* () {
      const h = harness();
      h.install(h.account("o").id, 1);
      yield* Effect.provide(scan, h.gh).pipe(
        Effect.provideService(
          Clock.Clock,
          modelClock(() => T0),
        ),
      );
      expect(yield* exec("SELECT due_at FROM reread_asks")).toEqual([{ due_at: T0 }]);
      const drained = yield* Effect.provide(drain, h.gh).pipe(
        Effect.provideService(
          Clock.Clock,
          modelClock(() => T0 + 5),
        ),
      );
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
