// `Discovered`: what discovery keeps and writes. Not in the Rust suite, which kept no asks and
// wrote only `replace_has_config`; `aRepoIsOnWithTheConfigFileUnlessOverridden` ports
// `a_repo_is_on_with_the_config_file_unless_overridden` from `crates/store/src/lib.rs` to a
// listing. The round-two review's reproductions are named for what they hold now.
import { describe, expect, it } from "@effect/vitest";
import { StoreError } from "@mergeloop/store/errors";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlError from "effect/sql/SqlError";
import {
  type Asked,
  Discovered,
  GONE_RECHECK_MAX_MS,
  GONE_RECHECK_MS,
  goneRecheck,
  MAX_ASKS,
  MAX_COVERED,
  MAX_LISTED,
  MAX_SERVED,
  type Shown,
  storeFault,
} from "../src/Discovered.ts";
import { isOn, Workspaces } from "../src/Workspaces.ts";
import { name } from "./fixtures.ts";
import { exec, Services, T0 } from "./support.ts";

const H = "run";

const shown = (repoId: number, s: string, hasConfig = true, isPrivate = false): Shown => ({
  repoId,
  name: name(s),
  private: isPrivate,
  hasConfig: Option.some(hasConfig),
});

const account = (installationId: number, login = `o${installationId}`) => ({
  installationId,
  account: login,
  accountType: "Organization",
  avatarUrl: `https://a/${installationId}`,
});

/** Every row, live or not: installation, id, name, gone, private, config, enabled. */
const rows = () =>
  exec(`SELECT installation_id AS i, repo_id AS r, name, gone_at IS NOT NULL AS gone,
      private AS p, has_config AS c, enabled AS e FROM repos ORDER BY installation_id, repo_id`);

const asks = () =>
  exec(
    "SELECT installation AS i, repository AS r, gen, due_at AS due, tries FROM reread_asks ORDER BY 1, 2",
  );

/** The one run, as App 42, kept as discovery's App. */
const hold = (holder = H, now = T0) =>
  Discovered.use((d) =>
    Effect.flatMap(d.hold(holder, 42, now, now + 60_000), (h) =>
      h._tag === "Unclaimed" ? d.claimApp(holder, 42) : Effect.void,
    ),
  );

/** Seen alive, then (with a listing) its listing written, or (without) its asks settled. */
const writeAll = (
  d: Discovered["Service"],
  holder: string,
  w: { installationId: number; account: string; accountType: string; avatarUrl: string },
  suspended: boolean,
  listing: Option.Option<{ repos: ReadonlyArray<Shown>; retire: ReadonlyArray<number> }>,
  served: ReadonlyArray<Asked>,
  now: number,
) =>
  Effect.gen(function* () {
    yield* d.sighted(
      holder,
      { _tag: "Alive", workspace: w, suspended },
      Option.isSome(listing) ? [] : served,
      now,
    );
    if (Option.isSome(listing)) {
      yield* d.writeInstallation(holder, w.installationId, listing.value, served, now);
    }
  });

/** The installation's own ask, as a run takes it. */
const own = (installationId: number, gen = 0): Asked => ({
  installationId,
  repoId: 0,
  gen,
  tries: 0,
});

/** The installation's listing, retiring every live row it lacks. */
const listing = (
  installationId: number,
  repos: ReadonlyArray<Shown>,
  served: ReadonlyArray<Asked> = [],
  now = T0,
) =>
  Effect.gen(function* () {
    const d = yield* Discovered;
    const live = yield* alive(d, installationId, now);
    const listed = new Set(repos.map((r) => r.repoId));
    yield* d.writeInstallation(
      H,
      installationId,
      { repos, retire: live.map((l) => l.repoId).filter((id) => !listed.has(id)) },
      served,
      now,
    );
  });

/** GitHub, as the App, showed the installation, not suspended. */
const alive = (d: Discovered["Service"], installationId: number, now: number, holder = H) =>
  d.sighted(
    holder,
    { _tag: "Alive", workspace: account(installationId), suspended: false },
    [],
    now,
  );

/** GitHub, as the App, answered 404 for the installation. */
const gone = (
  d: Discovered["Service"],
  installationId: number,
  now: number,
  served: ReadonlyArray<Asked> = [],
  holder = H,
) => Effect.asVoid(d.sighted(holder, { _tag: "Gone", installationId }, served, now));

const first = (units: ReadonlyArray<{ ask: Asked }>) => {
  const u = units[0];
  if (u === undefined) throw new Error("no unit");
  return u.ask;
};

describe("Discovered asks", () => {
  it.effect("askingTwiceIsAskingOnceWithANewGeneration", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* d.ask([{ installationId: 1, repoId: 5 }], T0);
      yield* d.ask(
        [
          { installationId: 1, repoId: 5 },
          { installationId: 1, repoId: 0 },
        ],
        T0 + 9,
      );
      // The repeat keeps when it was due: a hot repository does not move to the front.
      expect(yield* asks()).toEqual([
        { i: 1, r: 0, gen: 0, due: T0 + 9, tries: 0 },
        { i: 1, r: 5, gen: 1, due: T0, tries: 0 },
      ]);
      yield* d.ask([], T0);
      expect(yield* asks()).toHaveLength(2);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("anAskIsRefusedTypedPastItsBounds", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      const refused = (a: ReadonlyArray<{ installationId: number; repoId: number }>) =>
        Effect.map(Effect.flip(d.ask(a, T0)), (e) => e._tag);
      expect(yield* refused([{ installationId: 0, repoId: 1 }])).toBe("StoreError");
      expect(yield* refused([{ installationId: 1, repoId: -1 }])).toBe("StoreError");
      expect(yield* refused([{ installationId: 1.5, repoId: 1 }])).toBe("StoreError");
      const many = Array.from({ length: MAX_ASKS + 1 }, (_, i) => ({
        installationId: 1,
        repoId: i,
      }));
      expect(yield* refused(many)).toBe("StoreError");
      yield* d.ask(many.slice(0, MAX_ASKS), T0);
      expect(yield* asks()).toHaveLength(MAX_ASKS);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("dueAsksComeByWhenTheyWereDueAndAnInstallationCarriesItsOwnRepositories", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* listing(1, [shown(3, "o1/c")]);
      yield* d.ask([{ installationId: 2, repoId: 7 }], T0);
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0 + 1);
      yield* d.ask([{ installationId: 1, repoId: 3 }], T0 + 2);
      yield* d.ask([{ installationId: 3, repoId: 3 }], T0 + 3);
      yield* d.ask([{ installationId: 4, repoId: 4 }], T0 + 50);
      const units = yield* d.due(T0 + 10, 10, 10);
      expect(
        units.map((u) => [
          u.ask.installationId,
          u.ask.repoId,
          u.covered.map((c) => `${c.installationId}/${c.repoId}`),
          Option.getOrNull(u.name),
        ]),
      ).toEqual([
        [2, 7, [], null],
        [1, 0, ["1/3"], null],
        // Another installation's ask of the same repository id is its own.
        [3, 3, [], null],
      ]);
      expect((yield* d.due(T0 + 10, 1, 10)).map((u) => u.ask.repoId)).toEqual([7]);
      // A repository's ask past the limit is carried by its installation's all the same.
      expect((yield* d.due(T0 + 10, 2, 10))[1]?.covered.map((c) => c.repoId)).toEqual([3]);
      // Carrying none, its repository's ask is served alone, with its row's name.
      const alone = yield* d.due(T0 + 10, 10, 0);
      expect(
        alone.map((u) => [u.ask.installationId, u.ask.repoId, Option.getOrNull(u.name)]),
      ).toEqual([
        [2, 7, null],
        [1, 0, null],
        [1, 3, "o1/c"],
        [3, 3, null],
      ]);
      expect(yield* Effect.flip(d.due(T0, 0, 0))).toMatchObject({ _tag: "StoreError" });
      expect(yield* Effect.flip(d.due(T0, 101, 0))).toMatchObject({ _tag: "StoreError" });
      expect(yield* Effect.flip(d.due(T0, 1, MAX_COVERED + 1))).toMatchObject({
        _tag: "StoreError",
      });
    }).pipe(Effect.provide(Services)),
  );

  // Review, repro 7: one busy installation does not take the others' carrying.
  it.effect("eachInstallationCarriesUpToItsOwnCap", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* d.ask([{ installationId: 100, repoId: 0 }], T0);
      yield* d.ask(
        Array.from({ length: 5 }, (_, i) => ({ installationId: 100, repoId: i + 1 })),
        T0 + 100,
      );
      yield* d.ask(
        [
          { installationId: 200, repoId: 0 },
          { installationId: 200, repoId: 5 },
        ],
        T0,
      );
      const units = yield* d.due(T0 + 200, 20, 3);
      expect(
        units.map((u) => [u.ask.installationId, u.ask.repoId, u.covered.map((c) => c.repoId)]),
      ).toEqual([
        [100, 0, [1, 2, 3]],
        [200, 0, [5]],
        // Past the cap, served alone.
        [100, 4, []],
        [100, 5, []],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  // Review, repro 9: a repository's ask made after the run's time is not carried.
  it.effect("aRepositorysAskNotYetDueIsNotCarried", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* d.ask([{ installationId: 100, repoId: 0 }], T0);
      yield* d.ask([{ installationId: 100, repoId: 7 }], T0 + 5000);
      expect((yield* d.due(T0, 20, 10))[0]?.covered).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("anAskInFlightOutlivesTheReadThatTookItAndWaitsForTheNextRun", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0);
      const asked = first(yield* d.due(T0, 10, 0));
      // Asked again while its read is in flight.
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0 + 5);
      yield* writeAll(
        d,
        H,
        account(1),
        false,
        Option.some({ repos: [], retire: [] }),
        [asked],
        T0 + 7,
      );
      expect(yield* asks()).toEqual([{ i: 1, r: 0, gen: 1, due: T0 + 8, tries: 0 }]);
      // Not due again in the run that served it; the next settles it.
      expect(yield* d.due(T0 + 7, 10, 0)).toEqual([]);
      const next = first(yield* d.due(T0 + 8, 10, 0));
      yield* d.settle(H, [next], T0 + 8);
      expect(yield* asks()).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aFailedReadWaitsUntilItsTimeAndCountsATryOfItsOwnAskAlone", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* d.ask(
        [
          { installationId: 1, repoId: 0 },
          { installationId: 1, repoId: 4 },
          { installationId: 2, repoId: 0 },
        ],
        T0,
      );
      const unit = (yield* d.due(T0, 1, 10))[0];
      if (unit === undefined) throw new Error("no unit");
      expect(unit.covered.map((c) => c.repoId)).toEqual([4]);
      yield* d.retry(H, unit.ask, T0 + 60_000);
      // Its repository's ask, and the other installation's, are due as they were.
      expect(yield* asks()).toEqual([
        { i: 1, r: 0, gen: 0, due: T0 + 60_000, tries: 1 },
        { i: 1, r: 4, gen: 0, due: T0, tries: 0 },
        { i: 2, r: 0, gen: 0, due: T0, tries: 0 },
      ]);
    }).pipe(Effect.provide(Services)),
  );

  // Review, repro 1a: what one unit settles is bounded by construction.
  it.effect("aWriteSettlesAtMostMaxServedAsks", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      const many: Array<Asked> = Array.from({ length: MAX_SERVED + 1 }, (_, i) => ({
        installationId: 1,
        repoId: i,
        gen: 0,
        tries: 0,
      }));
      expect(yield* Effect.flip(d.settle(H, many, T0))).toMatchObject({ _tag: "StoreError" });
      yield* d.settle(H, many.slice(0, MAX_SERVED), T0);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRepositorysAskBecomesItsInstallations", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* d.ask([{ installationId: 1, repoId: 5 }], T0);
      yield* d.escalate(H, first(yield* d.due(T0, 10, 0)), T0 + 1);
      expect(yield* asks()).toEqual([{ i: 1, r: 0, gen: 0, due: T0 + 1, tries: 0 }]);
    }).pipe(Effect.provide(Services)),
  );
});

describe("Discovered's one run", () => {
  it.effect("oneRunHoldsUntilItLetsGoOrItsTimeEnds", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      // No App kept yet: held, unclaimed.
      expect(yield* d.hold("a", 42, T0, T0 + 100)).toEqual({ _tag: "Unclaimed" });
      yield* d.claimApp("a", 42);
      expect(yield* d.hold("b", 42, T0 + 99, T0 + 200)).toEqual({ _tag: "Busy" });
      yield* d.release("b");
      expect(yield* d.hold("b", 42, T0 + 99, T0 + 200)).toEqual({ _tag: "Busy" });
      expect(yield* d.hold("b", 42, T0 + 100, T0 + 200)).toEqual({ _tag: "Held" });
      yield* d.release("a");
      expect(yield* d.hold("c", 42, T0 + 150, T0 + 300)).toEqual({ _tag: "Busy" });
      yield* d.release("b");
      expect(yield* exec("SELECT holder, held_until FROM reread_runs")).toEqual([
        { holder: "", held_until: 0 },
      ]);
      expect(yield* d.hold("c", 42, T0 + 150, T0 + 300)).toEqual({ _tag: "Held" });
    }).pipe(Effect.provide(Services)),
  );

  // The App must be the App; a first run claims it only when its caller says so.
  it.effect("anotherAppHoldsNothingAndTheFirstRunClaimsOnlyWhenTold", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      expect(yield* d.hold("a", 42, T0, T0 + 100)).toEqual({ _tag: "Unclaimed" });
      // Unclaimed, it writes no claim of another holder's.
      expect(yield* Effect.flip(d.claimApp("x", 42))).toMatchObject({ _tag: "StoreError" });
      expect(yield* exec("SELECT * FROM reread_app")).toEqual([]);
      yield* d.claimApp("a", 42);
      yield* d.release("a");
      expect(yield* d.hold("b", 43, T0 + 1, T0 + 100)).toEqual({ _tag: "OtherApp", appId: 42 });
      expect(yield* exec("SELECT holder FROM reread_runs")).toEqual([{ holder: "" }]);
      // The operator's act: the App's row deleted. The next run is unclaimed again.
      yield* exec("DELETE FROM reread_app");
      expect(yield* d.hold("b", 43, T0 + 2, T0 + 100)).toEqual({ _tag: "Unclaimed" });
    }).pipe(Effect.provide(Services)),
  );

  it.effect("theWorkspacesKnownInstallationsAreWhatItKeepsAnythingOf", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      const w = yield* Workspaces;
      expect(yield* d.known).toEqual([]);
      yield* w.saveWorkspaces([account(9)], T0);
      yield* w.setHasConfig(8, { repoId: 80, name: name("o8/a") }, true, T0);
      yield* exec(
        `INSERT INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at) VALUES
          ('installation:5', 'k', x'00', x'00', '', 'k', 0), ('instance', 'k', x'00', x'00', '', 'k', 0)`,
      );
      yield* exec("INSERT INTO installation_states (installation_id, suspended_at) VALUES (4, 1)");
      yield* exec(
        "INSERT INTO workspace_settings (installation_id, kind, settings, updated_at) VALUES (6, 'review', '{}', 0)",
      );
      // Newest first; one seen gone is not known, whatever it keeps.
      yield* w.saveWorkspaces([account(7)], T0);
      yield* exec("INSERT INTO installation_states (installation_id, gone_at) VALUES (7, 1)");
      expect(yield* d.known).toEqual([9, 8, 6, 5, 4]);
    }).pipe(Effect.provide(Services)),
  );

  // Item 4, review repro 6: a run that outlived its hold writes nothing, and leaves its asks.
  it.effect("aRunThatLostItsHoldWritesNothing", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* d.ask([{ installationId: 100, repoId: 0 }], T0);
      yield* d.hold("run1", 42, T0, T0 + 1000);
      yield* d.claimApp("run1", 42);
      const ask1 = first(yield* d.due(T0, 20, 0));
      yield* d.ask([{ installationId: 100, repoId: 0 }], T0 + 10);
      // Its time runs out; another holds the run and writes what it read.
      yield* d.hold("run2", 42, T0 + 1000, T0 + 2000);
      const ask2 = first(yield* d.due(T0 + 1000, 20, 0));
      yield* writeAll(
        d,
        "run2",
        account(100),
        false,
        Option.some({ repos: [shown(1, "o100/r1")], retire: [] }),
        [ask2],
        T0 + 1000,
      );
      yield* d.release("run2");
      // The first wakes, and every write of it fails whole.
      for (const write of [
        d.writeInstallation("run1", 100, { repos: [], retire: [1] }, [ask1], T0),
        Effect.asVoid(
          d.sighted("run1", { _tag: "Alive", workspace: account(100), suspended: true }, [], T0),
        ),
        d.claimApp("run1", 42),
        d.writeRepository("run1", 100, shown(1, "o100/zzz"), ask1, T0),
        d.settle("run1", [ask1], T0),
        d.escalate("run1", ask1, T0),
        d.retry("run1", ask1, T0 + 9),
        gone(d, 100, T0, [ask1], "run1"),
        d.askPage("run1", [7], 2, T0),
        d.askLast("run1", [7], T0),
      ]) {
        expect(yield* Effect.flip(write)).toMatchObject({
          _tag: "StoreError",
          message: expect.stringContaining("no longer holds"),
        });
      }
      expect((yield* rows()).map((r) => [r.r, r.name, r.gone])).toEqual([[1, "o100/r1", 0]]);
      expect(yield* exec("SELECT count(*) AS n FROM reread_guard")).toEqual([{ n: 0 }]);
      expect(yield* exec("SELECT * FROM installation_states WHERE gone_at IS NOT NULL")).toEqual(
        [],
      );
    }).pipe(Effect.provide(Services)),
  );

  // Item 5: the scan's last page and its asking for every known installation are one batch.
  it.effect("theScanAsksAPageAtATimeThenItsLastPageAndEveryKnownInstallationAtOnce", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      const w = yield* Workspaces;
      yield* hold();
      expect(yield* d.scanPage).toBe(1);
      yield* d.askPage(H, [1, 2], 2, T0);
      expect(yield* d.scanPage).toBe(2);
      expect(yield* Effect.flip(d.askPage(H, [3], 0, T0))).toMatchObject({ _tag: "StoreError" });
      yield* w.saveWorkspaces([account(9)], T0);
      yield* w.setHasConfig(8, { repoId: 80, name: name("o8/a") }, true, T0);
      yield* w.setHasConfig(7, { repoId: 70, name: name("o7/a") }, true, T0);
      yield* w.forget(7, 70, T0);
      // What `forget` deletes, kept without an account: asked for too. A scope that only looks
      // like an installation's is not.
      yield* exec(
        `INSERT INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at) VALUES
          ('installation:5', 'k', x'00', x'00', '', 'k', 0), ('instance', 'k', x'00', x'00', '', 'k', 0),
          ('Installation:6', 'k', x'00', x'00', '', 'k', 0), ('installation;7', 'k', x'00', x'00', '', 'k', 0)`,
      );
      yield* exec(
        "INSERT INTO workspace_settings (installation_id, kind, settings, updated_at) VALUES (4, 'review', '{}', 0)",
      );
      yield* exec("INSERT INTO fair_use (installation_id, kind, at) VALUES (3, 'pr', 0)");
      yield* exec("INSERT INTO installation_states (installation_id, suspended_at) VALUES (11, 1)");
      yield* d.askLast(H, [10], T0 + 1);
      expect(yield* d.scanPage).toBe(1);
      expect((yield* asks()).map((a) => [a.i, a.r, a.gen])).toEqual([
        [1, 0, 0],
        [2, 0, 0],
        [3, 0, 0],
        [4, 0, 0],
        [5, 0, 0],
        [8, 0, 0],
        [9, 0, 0],
        [10, 0, 0],
        [11, 0, 0],
      ]);
    }).pipe(Effect.provide(Services)),
  );
});

describe("Discovered gone and suspended", () => {
  const seedTenant = (id: number) =>
    Effect.gen(function* () {
      yield* listing(id, [shown(id * 10, `o${id}/a`)]);
      yield* exec(
        "INSERT INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at) VALUES (?, 'k', x'00', x'00', '', 'k', 0)",
        `installation:${id}`,
      );
      yield* exec(
        "INSERT INTO workspace_settings (installation_id, kind, settings, updated_at) VALUES (?, 'review', '{}', 0)",
        id,
      );
      yield* exec(
        "INSERT INTO billing (installation_id, stripe_customer, stripe_subscription, stripe_item, status, quantity, trial_end) VALUES (?, 'c', 's', 'i', 'active', 1, 0)",
        id,
      );
    });
  const kept = (id: number) =>
    Effect.gen(function* () {
      return {
        secrets: (yield* exec(
          "SELECT count(*) AS n FROM secrets WHERE scope = ?",
          `installation:${id}`,
        ))[0]?.n,
        settings: (yield* exec(
          "SELECT count(*) AS n FROM workspace_settings WHERE installation_id = ?",
          id,
        ))[0]?.n,
        account: (yield* exec(
          "SELECT count(*) AS n FROM workspaces WHERE installation_id = ?",
          id,
        ))[0]?.n,
        billing: (yield* exec("SELECT count(*) AS n FROM billing WHERE installation_id = ?", id))[0]
          ?.n,
      };
    });

  // A 404 retires at once, marks what it retired, deletes nothing, and reads again soon.
  it.effect("goneRetiresAtOnceDeletesNothingAndIsReadAgainSoon", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* seedTenant(1);
      yield* gone(d, 1, T0);
      expect((yield* rows()).map((r) => [r.r, r.gone])).toEqual([[10, 1]]);
      expect(yield* kept(1)).toEqual({ secrets: 1, settings: 1, account: 1, billing: 1 });
      expect(yield* asks()).toEqual([{ i: 1, r: 0, gen: 0, due: T0 + GONE_RECHECK_MS, tries: 0 }]);
      expect(yield* exec("SELECT gone_at, suspended_at FROM installation_states")).toEqual([
        { gone_at: T0, suspended_at: null },
      ]);
      // Its next 404, five hours on, keeps when it went gone, and reads again later.
      yield* gone(d, 1, T0 + 5 * GONE_RECHECK_MS, [own(1)]);
      expect(yield* exec("SELECT gone_at FROM installation_states")).toEqual([{ gone_at: T0 }]);
      expect((yield* asks()).map((a) => a.due)).toEqual([
        T0 + 5 * GONE_RECHECK_MS + (5 * GONE_RECHECK_MS) / 4,
      ]);
      // A month on: nothing deleted, and its ask is kept.
      for (let at = T0; at <= T0 + 30 * 24 * GONE_RECHECK_MS; at += 6 * GONE_RECHECK_MS) {
        yield* gone(d, 1, at, [own(1)]);
      }
      expect(yield* kept(1)).toEqual({ secrets: 1, settings: 1, account: 1, billing: 1 });
      expect(yield* asks()).toHaveLength(1);
    }).pipe(Effect.provide(Services)),
  );

  // A suspended installation found gone is gone, no longer suspended.
  it.effect("aSuspendedInstallationFoundGoneIsGone", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* writeAll(d, H, account(1), true, Option.none(), [], T0);
      yield* gone(d, 1, T0 + 1);
      expect(yield* exec("SELECT gone_at, suspended_at FROM installation_states")).toEqual([
        { gone_at: T0 + 1, suspended_at: null },
      ]);
    }).pipe(Effect.provide(Services)),
  );

  // A clock that goes back does not move when it went gone.
  it.effect("aClockThatGoesBackKeepsWhenItWentGone", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* gone(d, 1, T0);
      yield* gone(d, 1, T0 + 10_000);
      yield* gone(d, 1, T0 + 5_000);
      expect(yield* exec("SELECT gone_at FROM installation_states")).toEqual([{ gone_at: T0 }]);
    }).pipe(Effect.provide(Services)),
  );

  // Re-reads are spaced as it stays gone, at most daily.
  it.effect("aGoneInstallationIsReadAgainLessOftenTheLongerItIsGone", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      const nexts: Array<number> = [];
      let at = T0;
      for (let n = 0; n < 40; n++) {
        yield* gone(d, 1, at, [own(1)]);
        const due = Number((yield* asks())[0]?.due);
        nexts.push(due - at);
        at = due;
      }
      expect(nexts[0]).toBe(GONE_RECHECK_MS);
      expect(nexts.every((n, i) => i === 0 || n >= (nexts[i - 1] ?? 0))).toBe(true);
      expect(Math.max(...nexts)).toBe(GONE_RECHECK_MAX_MS);
      expect(goneRecheck(0)).toBe(GONE_RECHECK_MS);
      expect(goneRecheck(40 * GONE_RECHECK_MAX_MS)).toBe(GONE_RECHECK_MAX_MS);
      expect(GONE_RECHECK_MAX_MS).toBe(24 * GONE_RECHECK_MS);
    }).pipe(Effect.provide(Services)),
  );

  // A 404 that came while the ask was asked again leaves it due at once.
  it.effect("anAskAskedAgainWhileItsInstallationWasFoundGoneIsDueJustAfter", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0);
      const asked = first(yield* d.due(T0, 10, 0));
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0);
      yield* gone(d, 1, T0, [asked]);
      expect(yield* asks()).toEqual([{ i: 1, r: 0, gen: 1, due: T0 + 1, tries: 0 }]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aSightingBringsBackExactlyWhatThe404Retired", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      const w = yield* Workspaces;
      yield* hold();
      yield* seedTenant(1);
      // Another row, retired in the same millisecond for its own reason.
      yield* w.setEnabled(1, { repoId: 11, name: name("o1/b") }, Option.some(true), T0 - 1);
      yield* w.forget(1, 11, T0);
      yield* gone(d, 1, T0);
      // Seen alive, with no listing after it: its repository is back, settings and all.
      expect(yield* alive(d, 1, T0 + 1)).toEqual([{ repoId: 10, name: "o1/a" }]);
      expect((yield* rows()).map((r) => [r.r, r.gone])).toEqual([
        [10, 0],
        [11, 1],
      ]);
      expect(yield* exec("SELECT gone_at FROM installation_states")).toEqual([{ gone_at: null }]);
      expect(
        yield* exec("SELECT count(*) AS n FROM repos WHERE gone_with_installation = 1"),
      ).toEqual([{ n: 0 }]);
      // Two 404s, then a sighting: the second keeps the first's mark.
      yield* gone(d, 1, T0 + 2);
      yield* gone(d, 1, T0 + 3);
      expect(yield* alive(d, 1, T0 + 4)).toEqual([{ repoId: 10, name: "o1/a" }]);
      // A row that moved elsewhere meanwhile is not brought back twice.
      yield* gone(d, 1, T0 + 5);
      yield* listing(3, [shown(10, "o3/a")], [], T0 + 6);
      yield* alive(d, 1, T0 + 7);
      expect(
        yield* exec(
          "SELECT installation_id AS i FROM repos WHERE repo_id = 10 AND gone_at IS NULL",
        ),
      ).toEqual([{ i: 3 }]);
    }).pipe(Effect.provide(Services)),
  );

  // Blocker 1: a row that cannot come back stays retired, and fails nothing.
  it.effect("aRowWhoseNameIsTakenStaysRetiredAndTheSightingIsWritten", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      const w = yield* Workspaces;
      yield* hold();
      const foo = name("o1/foo");
      yield* w.setEnabled(1, { repoId: 1, name: foo }, Option.some(true), T0 - 1000);
      yield* w.setEnabled(1, { repoId: 2, name: foo }, Option.some(true), T0);
      yield* gone(d, 1, T0);
      // While gone, a third takes the name, and a second 404 retires it too: rows 2 and 3, both
      // the 404s', of one name. Neither comes back, and the sighting stands.
      yield* w.setEnabled(1, { repoId: 3, name: foo }, Option.some(true), T0 + 1);
      yield* gone(d, 1, T0 + 2);
      expect(yield* alive(d, 1, T0 + 3)).toEqual([]);
      expect(yield* exec("SELECT gone_at FROM installation_states")).toEqual([{ gone_at: null }]);
      expect((yield* rows()).map((r) => [r.r, r.gone])).toEqual([
        [1, 1],
        [2, 1],
        [3, 1],
      ]);
      // One the 404 retired whose name a live row took meanwhile stays retired.
      yield* w.setEnabled(1, { repoId: 3, name: foo }, Option.some(true), T0 + 4);
      yield* w.setEnabled(1, { repoId: 4, name: name("o1/bar") }, Option.some(true), T0 + 4);
      yield* gone(d, 1, T0 + 5);
      yield* w.setEnabled(1, { repoId: 2, name: foo }, Option.some(true), T0 + 6);
      expect(yield* alive(d, 1, T0 + 7)).toEqual([
        { repoId: 2, name: "o1/foo" },
        { repoId: 4, name: "o1/bar" },
      ]);
    }).pipe(Effect.provide(Services)),
  );

  // A row the sighting could not bring back loses its mark: no later sighting brings it back.
  it.effect("aRowASightingLeftRetiredIsNotBroughtBackByTheNext", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      const w = yield* Workspaces;
      yield* hold();
      const foo = name("o1/foo");
      yield* w.setEnabled(1, { repoId: 2, name: foo }, Option.some(true), T0);
      yield* gone(d, 1, T0 + 1);
      yield* w.setEnabled(1, { repoId: 3, name: foo }, Option.some(true), T0 + 2);
      expect(yield* alive(d, 1, T0 + 3)).toEqual([{ repoId: 3, name: "o1/foo" }]);
      yield* w.forget(1, 3, T0 + 4);
      expect(yield* alive(d, 1, T0 + 5)).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  // A 404 settles the repository asks its installation's ask carried.
  it.effect("aGoneInstallationSettlesTheAsksItCarried", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* d.ask(
        [
          { installationId: 1, repoId: 0 },
          { installationId: 1, repoId: 5 },
        ],
        T0,
      );
      const [unit] = yield* d.due(T0, 10, 10);
      if (unit === undefined) throw new Error("no unit");
      yield* gone(d, 1, T0, [unit.ask, ...unit.covered]);
      expect((yield* asks()).map((a) => [a.r, a.due])).toEqual([[0, T0 + GONE_RECHECK_MS]]);
    }).pipe(Effect.provide(Services)),
  );

  // Blocker 1: any other write of a row clears the 404's mark.
  it.effect("anyOtherWriteOfARowClearsThe404sMark", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* listing(1, [shown(10, "o1/a"), shown(11, "o1/b")]);
      yield* gone(d, 1, T0 + 1);
      yield* exec("UPDATE repos SET enabled = 0 WHERE repo_id = 10");
      expect(yield* alive(d, 1, T0 + 3)).toEqual([{ repoId: 11, name: "o1/b" }]);
    }).pipe(Effect.provide(Services)),
  );

  // Item 7: suspended is recorded, makes the queue off, and lifts when GitHub shows it lifted.
  it.effect("aSuspendedInstallationsRepositoriesStayButAreOff", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      const w = yield* Workspaces;
      yield* hold();
      yield* listing(1, [shown(10, "o1/a")]);
      const on = () =>
        Effect.map(w.reposOn(100, Option.none()), (p) => p.rows.map((s) => s.repoId));
      expect(yield* on()).toEqual([10]);
      yield* writeAll(d, H, account(1, "renamed"), true, Option.none(), [], T0 + 5);
      expect((yield* rows()).map((r) => [r.r, r.gone])).toEqual([[10, 0]]);
      expect(yield* exec("SELECT account FROM workspaces")).toEqual([{ account: "renamed" }]);
      expect(yield* exec("SELECT suspended_at FROM installation_states")).toEqual([
        { suspended_at: T0 + 5 },
      ]);
      const state = yield* w.repoState(1, 10);
      expect(Option.map(state, (s) => [s.suspended, isOn(s)])).toEqual(Option.some([true, false]));
      expect(yield* on()).toEqual([]);
      // Still suspended later: since the first time.
      yield* writeAll(d, H, account(1), true, Option.none(), [], T0 + 9);
      expect(yield* exec("SELECT suspended_at FROM installation_states")).toEqual([
        { suspended_at: T0 + 5 },
      ]);
      yield* listing(1, [shown(10, "o1/a")], [], T0 + 10);
      expect(yield* on()).toEqual([10]);
    }).pipe(Effect.provide(Services)),
  );

  // Item 7: a reader that means "on" gets those alone.
  it.effect("reposOnReturnsTheRepositoriesWhoseQueuesRunAlone", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* hold();
      yield* listing(1, [shown(1, "o/a", true), shown(2, "o/b", false), shown(3, "o/c", true)]);
      yield* w.setEnabled(1, { repoId: 3, name: name("o/c") }, Option.some(false), T0);
      yield* w.setEnabled(1, { repoId: 2, name: name("o/b") }, Option.some(true), T0);
      const all = yield* w.repos(100, Option.none());
      expect(all.rows).toHaveLength(3);
      const first = yield* w.reposOn(1, Option.none());
      expect(first.rows.map((s) => s.repoId)).toEqual([1]);
      const rest = yield* w.reposOn(100, first.next);
      expect(rest.rows.map((s) => s.repoId)).toEqual([2]);
      const plan = yield* exec(
        "EXPLAIN QUERY PLAN SELECT * FROM repos WHERE gone_at IS NULL AND (enabled = 1 OR (enabled IS NULL AND has_config = 1)) ORDER BY installation_id, name",
      );
      expect(JSON.stringify(plan)).toContain("repos_on");
    }).pipe(Effect.provide(Services)),
  );
});

describe("Discovered writes", () => {
  it.effect("aListingIsWhatTheInstallationHasRetiringOnlyWhatIsConfirmed", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* listing(1, [shown(10, "o1/a"), shown(11, "o1/b", false, true)]);
      expect(yield* rows()).toEqual([
        { i: 1, r: 10, name: "o1/a", gone: 0, p: 0, c: 1, e: null },
        { i: 1, r: 11, name: "o1/b", gone: 0, p: 1, c: 0, e: null },
      ]);
      expect(yield* exec("SELECT account FROM workspaces WHERE installation_id = 1")).toEqual([
        { account: "o1" },
      ]);
      // Review, repro 4: a listing that lacks `b`, but `b` is not confirmed gone: it stays.
      yield* writeAll(
        d,
        H,
        account(1),
        false,
        Option.some({ repos: [shown(10, "o1/a", false, true), shown(12, "o1/c")], retire: [] }),
        [],
        T0,
      );
      expect((yield* rows()).map((r) => [r.r, r.gone, r.p, r.c])).toEqual([
        [10, 0, 1, 0],
        [11, 0, 1, 0],
        [12, 0, 0, 1],
      ]);
      // Confirmed: retired. Asking to retire a listed one retires nothing.
      yield* writeAll(
        d,
        H,
        account(1),
        false,
        Option.some({ repos: [shown(10, "o1/a"), shown(12, "o1/c")], retire: [11, 12] }),
        [],
        T0,
      );
      expect((yield* rows()).map((r) => [r.r, r.gone])).toEqual([
        [10, 0],
        [11, 1],
        [12, 0],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aConfigFileGitHubWouldNotShowKeepsWhatItHad", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* listing(1, [shown(10, "o1/a", true)]);
      const unknown = (repoId: number, s: string): Shown => ({
        repoId,
        name: name(s),
        private: false,
        hasConfig: Option.none(),
      });
      yield* writeAll(
        d,
        H,
        account(1),
        false,
        Option.some({ repos: [unknown(10, "o1/a"), unknown(11, "o1/b")], retire: [] }),
        [],
        T0,
      );
      expect((yield* rows()).map((r) => [r.r, r.c])).toEqual([
        [10, 1],
        [11, 0],
      ]);
      yield* d.ask([{ installationId: 1, repoId: 10 }], T0);
      yield* d.writeRepository(H, 1, unknown(10, "o1/a"), first(yield* d.due(T0, 10, 0)), T0);
      expect((yield* rows()).map((r) => [r.r, r.c])).toEqual([
        [10, 1],
        [11, 0],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  // Item 7: a row the dashboard made has no visibility; a read writes it.
  it.effect("aRowWithoutVisibilityGetsIt", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const d = yield* Discovered;
      yield* hold();
      yield* w.setEnabled(1, { repoId: 10, name: name("o1/a") }, Option.some(true), T0);
      yield* w.setEnabled(1, { repoId: 11, name: name("o1/b") }, Option.some(true), T0);
      expect((yield* rows()).map((r) => r.p)).toEqual([null, null]);
      // Only the visibility differs from what the row holds.
      yield* listing(1, [shown(10, "o1/a", false, false), shown(11, "o1/b", false, true)]);
      expect((yield* rows()).map((r) => r.p)).toEqual([0, 1]);
      yield* w.setEnabled(1, { repoId: 12, name: name("o1/c") }, Option.some(true), T0);
      yield* d.ask([{ installationId: 1, repoId: 12 }], T0);
      yield* d.writeRepository(
        H,
        1,
        shown(12, "o1/c", false, false),
        first(yield* d.due(T0, 10, 0)),
        T0,
      );
      expect((yield* rows()).map((r) => r.p)).toEqual([0, 1, 0]);
    }).pipe(Effect.provide(Services)),
  );

  // Rust: `a_repo_is_on_with_the_config_file_unless_overridden`, through a listing.
  it.effect("aRepoIsOnWithTheConfigFileUnlessOverridden", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* hold();
      yield* listing(9, [shown(1, "o/a"), shown(2, "o/b")]);
      yield* w.setEnabled(9, { repoId: 2, name: name("o/b") }, Option.some(false), T0);
      // The same name under another installation is its own row.
      yield* w.setEnabled(10, { repoId: 3, name: name("o/a") }, Option.some(true), T0);
      const on = () =>
        Effect.map(w.repos(100, Option.none()), (p) =>
          p.rows.map((s) => [s.installationId, s.repo.toString(), isOn(s)]),
        );
      expect(yield* on()).toEqual([
        [9, "o/a", true],
        [9, "o/b", false],
        [10, "o/a", true],
      ]);
      // `a` lost its file; `b` follows its file again.
      yield* listing(9, [shown(1, "o/a", false), shown(2, "o/b")]);
      yield* w.setEnabled(9, { repoId: 2, name: name("o/b") }, Option.none(), T0);
      yield* w.setConfigError(9, 2, Option.some("bad"));
      expect(yield* on()).toEqual([
        [9, "o/a", false],
        [9, "o/b", true],
        [10, "o/a", true],
      ]);
      // A listing keeps what the dashboard and the queue set.
      yield* listing(9, [shown(1, "o/a", false), shown(2, "o/b")]);
      const b = yield* w.repoState(9, 2);
      expect(Option.map(b, (s) => Option.getOrNull(s.configError))).toEqual(Option.some("bad"));
    }).pipe(Effect.provide(Services)),
  );

  it.effect("renamesAmongTheListedSwapsAndChainsToo", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* hold();
      yield* listing(1, [shown(1, "o/a"), shown(2, "o/b"), shown(3, "o/c")]);
      // The same names in another installation, which its listing must not touch.
      yield* listing(2, [shown(21, "o/a"), shown(22, "o/b")]);
      yield* w.setEnabled(1, { repoId: 1, name: name("o/a") }, Option.some(true), T0);
      yield* listing(1, [shown(1, "o/b"), shown(2, "o/a"), shown(3, "o/d")]);
      expect((yield* rows()).map((r) => [r.i, r.r, r.name, r.gone, r.e])).toEqual([
        [1, 1, "o/b", 0, 1],
        [1, 2, "o/a", 0, null],
        [1, 3, "o/d", 0, null],
        [2, 21, "o/a", 0, null],
        [2, 22, "o/b", 0, null],
      ]);
      yield* listing(1, [shown(1, "o/a"), shown(2, "o/d"), shown(3, "o/e")]);
      expect((yield* rows()).slice(0, 3).map((r) => [r.r, r.name])).toEqual([
        [1, "o/a"],
        [2, "o/d"],
        [3, "o/e"],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRepositoryDeletedAndMadeAgainUnderItsNameIsANewRow", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* hold();
      yield* listing(1, [shown(1, "o/a")]);
      yield* w.setEnabled(1, { repoId: 1, name: name("o/a") }, Option.some(true), T0);
      yield* listing(1, [shown(2, "o/a")]);
      expect((yield* rows()).map((r) => [r.r, r.name, r.gone, r.e])).toEqual([
        [1, "o/a", 1, 1],
        [2, "o/a", 0, null],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aTransferRetiresTheOtherInstallationsRowAndATransferBackRevivesIt", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* hold();
      yield* listing(1, [shown(5, "o1/x")]);
      yield* w.setEnabled(1, { repoId: 5, name: name("o1/x") }, Option.some(true), T0);
      yield* listing(2, [shown(5, "o2/x"), shown(6, "o2/y")]);
      expect((yield* rows()).map((r) => [r.i, r.r, r.name, r.gone, r.e])).toEqual([
        [1, 5, "o1/x", 1, 1],
        [2, 5, "o2/x", 0, null],
        [2, 6, "o2/y", 0, null],
      ]);
      yield* listing(1, [shown(5, "o1/x")]);
      expect((yield* rows()).map((r) => [r.i, r.r, r.gone, r.e])).toEqual([
        [1, 5, 0, 1],
        [2, 5, 1, null],
        [2, 6, 0, null],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aListingTouchesNoOtherInstallationsRowItDoesNotList", () =>
    Effect.gen(function* () {
      yield* hold();
      yield* listing(2, [shown(20, "o2/a"), shown(21, "o1/a")]);
      const before = yield* exec("SELECT * FROM repos WHERE installation_id = 2 ORDER BY repo_id");
      yield* listing(1, [shown(10, "o1/a"), shown(11, "o1/b")]);
      yield* listing(1, []);
      expect(yield* exec("SELECT * FROM repos WHERE installation_id = 2 ORDER BY repo_id")).toEqual(
        before,
      );
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aListingIsRefusedTypedWhenItCannotBeGitHubs", () =>
    Effect.gen(function* () {
      yield* hold();
      const typed = (repos: ReadonlyArray<Shown>) =>
        Effect.map(Effect.flip(listing(1, repos)), (e) => e._tag);
      expect(yield* typed([shown(1, "o/a"), shown(1, "o/b")])).toBe("StoreError");
      expect(yield* Effect.flip(listing(1, [shown(1, "o/a"), shown(2, "o/a")]))).toMatchObject({
        message: expect.stringContaining("listed twice"),
      });
      expect(yield* typed([shown(0, "o/a")])).toBe("StoreError");
      expect(
        yield* typed(Array.from({ length: MAX_LISTED + 1 }, (_, i) => shown(i + 1, `o/r${i}`))),
      ).toBe("StoreError");
      expect(yield* rows()).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("theLargestListingIsOneBatchD1Takes", () =>
    Effect.gen(function* () {
      yield* hold();
      const long = "n".repeat(90);
      const repos = Array.from({ length: MAX_LISTED }, (_, i) =>
        shown(i + 1, `owner-${"x".repeat(30)}/${long}${i}`),
      );
      yield* listing(1, repos);
      expect(yield* exec("SELECT count(*) AS n FROM repos WHERE gone_at IS NULL")).toEqual([
        { n: MAX_LISTED },
      ]);
      expect(yield* exec("SELECT count(*) AS n FROM reread_listing")).toEqual([{ n: 0 }]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRepositorysReadWritesItAndRetiresItsRowInAnotherInstallation", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* listing(2, [shown(5, "o2/x")]);
      yield* d.ask([{ installationId: 1, repoId: 5 }], T0);
      expect(
        yield* d.writeRepository(
          H,
          1,
          shown(5, "o1/x", true, true),
          first(yield* d.due(T0, 10, 0)),
          T0,
        ),
      ).toBe(true);
      expect((yield* rows()).map((r) => [r.i, r.r, r.name, r.gone, r.p, r.c])).toEqual([
        [1, 5, "o1/x", 0, 1, 1],
        [2, 5, "o2/x", 1, 0, 1],
      ]);
      expect(yield* asks()).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRepositorysReadOfANameAnotherHoldsWritesNothingAndAsksTheInstallation", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* listing(1, [shown(1, "o/a"), shown(2, "o/b")]);
      yield* listing(3, [shown(9, "o3/z")]);
      // Another installation's live row of the same name blocks nothing here.
      yield* listing(4, [shown(41, "o/z")]);
      const before = yield* rows();
      yield* d.ask([{ installationId: 1, repoId: 2 }], T0);
      expect(
        yield* d.writeRepository(H, 1, shown(2, "o/a"), first(yield* d.due(T0, 10, 0)), T0 + 1),
      ).toBe(false);
      expect(yield* rows()).toEqual(before);
      expect(yield* asks()).toEqual([{ i: 1, r: 0, gen: 0, due: T0 + 1, tries: 0 }]);
      yield* exec("DELETE FROM reread_asks");
      yield* d.ask([{ installationId: 1, repoId: 9 }], T0);
      expect(
        yield* d.writeRepository(H, 1, shown(9, "o/z"), first(yield* d.due(T0 + 1, 10, 0)), T0 + 2),
      ).toBe(true);
    }).pipe(Effect.provide(Services)),
  );

  // From the mutation pass.
  it.effect("anAccountWrittenAgainUnchangedKeepsItsTime", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* writeAll(d, H, account(1), false, Option.none(), [], T0);
      yield* writeAll(d, H, account(1), false, Option.none(), [], T0 + 9);
      expect(yield* exec("SELECT updated_at FROM workspaces")).toEqual([{ updated_at: T0 }]);
      yield* writeAll(d, H, account(1, "renamed"), false, Option.none(), [], T0 + 10);
      expect(yield* exec("SELECT updated_at FROM workspaces")).toEqual([{ updated_at: T0 + 10 }]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("anAskAskedAgainWhileItsReadSucceededStartsItsTriesOver", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0);
      yield* d.retry(H, first(yield* d.due(T0, 10, 0)), T0 + 1);
      const asked = first(yield* d.due(T0 + 1, 10, 0));
      expect(asked.tries).toBe(1);
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0 + 2);
      yield* d.settle(H, [asked], T0 + 3);
      expect(yield* asks()).toEqual([{ i: 1, r: 0, gen: 1, due: T0 + 4, tries: 0 }]);
    }).pipe(Effect.provide(Services)),
  );

  // From the third review's mutation pass.
  it.effect("anAskOfInstallationZeroIsRefusedWhereverItIsGiven", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      const zero = { installationId: 0, repoId: 0, gen: 0, tries: 0 };
      expect(yield* Effect.flip(d.settle(H, [zero], T0))).toMatchObject({ _tag: "StoreError" });
      expect(
        yield* Effect.flip(
          d.writeInstallation(H, 1, { repos: [shown(1, "o/a")], retire: [] }, [], T0, [
            { asks: [zero], until: T0 + 1, tried: true },
          ]),
        ),
      ).toMatchObject({ _tag: "StoreError" });
      expect(yield* rows()).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  // Asks a write leaves: due at their time, a try more only when tried.
  it.effect("anAskAWriteLeavesCountsATryOnlyWhenTried", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* d.ask(
        [
          { installationId: 1, repoId: 0 },
          { installationId: 1, repoId: 5 },
        ],
        T0,
      );
      const [unit] = yield* d.due(T0, 10, 10);
      if (unit === undefined) throw new Error("no unit");
      yield* d.writeInstallation(H, 1, { repos: [], retire: [] }, [], T0, [
        { asks: [unit.ask], until: T0 + 60_000, tried: true },
        { asks: [...unit.covered], until: T0 + 1, tried: false },
      ]);
      expect((yield* asks()).map((a) => [a.r, a.due, a.tries])).toEqual([
        [0, T0 + 60_000, 1],
        [5, T0 + 1, 0],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  // Nothing is forgotten, so the scan asks for a gone installation too: it is read as it says.
  it.effect("theScanAsksForAGoneInstallationToo", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      yield* gone(d, 12, T0 - 1);
      yield* exec("DELETE FROM reread_asks");
      yield* d.askLast(H, [], T0);
      expect((yield* asks()).map((a) => a.i)).toEqual([12]);
    }).pipe(Effect.provide(Services)),
  );

  // Blocker 3: whose a failed write is.
  it.effect("aFailedWriteIsTheUnitsOnlyWhenItsOwnDataBrokeAConstraintOrASize", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* hold();
      const sqlSaid = (message: string) =>
        new StoreError({
          message: "write",
          cause: new SqlError.SqlError({
            reason: new SqlError.UnknownError({ cause: new Error(message), message }),
          }),
        });
      expect(storeFault(new StoreError({ message: "a name past 1024 bytes" }))).toBe("Unit");
      expect(
        storeFault(sqlSaid("UNIQUE constraint failed: repos.installation_id, repos.name")),
      ).toBe("Unit");
      expect(storeFault(sqlSaid("D1_ERROR: string or blob too big: SQLITE_TOOBIG"))).toBe("Unit");
      expect(storeFault(sqlSaid("D1_ERROR: Network connection lost."))).toBe("Store");
      expect(storeFault(sqlSaid("D1_ERROR: D1 DB is overloaded. Too many requests queued."))).toBe(
        "Store",
      );
      // As the database says them: a listing keeping a row whose name it gives another.
      yield* listing(1, [shown(1, "o/a")]);
      const refused = yield* Effect.flip(
        d.writeInstallation(H, 1, { repos: [shown(2, "o/a")], retire: [] }, [], T0),
      );
      expect(storeFault(refused)).toBe("Unit");
      yield* d.release(H);
      expect(storeFault(yield* Effect.flip(d.settle(H, [own(1)], T0)))).toBe("HoldLost");
    }).pipe(Effect.provide(Services)),
  );
});
