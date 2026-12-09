// `Discovered`: what discovery keeps and writes. Not in the Rust suite, which kept no asks and
// wrote only `replace_has_config`; `aRepoIsOnWithTheConfigFileUnlessOverridden` ports
// `a_repo_is_on_with_the_config_file_unless_overridden` from `crates/store/src/lib.rs` to a
// listing.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  type Asked,
  Discovered,
  MAX_ASKS,
  MAX_COVERED,
  MAX_LISTED,
  type Shown,
} from "../src/Discovered.ts";
import { isOn, Workspaces } from "../src/Workspaces.ts";
import { name } from "./fixtures.ts";
import { exec, Services, T0 } from "./support.ts";

const shown = (repoId: number, s: string, hasConfig = true, isPrivate = false): Shown => ({
  repoId,
  name: name(s),
  private: isPrivate,
  hasConfig,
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

const listing = (
  installationId: number,
  repos: ReadonlyArray<Shown>,
  served: ReadonlyArray<Asked> = [],
) =>
  Discovered.use((d) =>
    d.writeInstallation(account(installationId), Option.some(repos), served, T0),
  );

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

  it.effect("dueAsksComeByWhenTheyWereDueAndAnInstallationCarriesItsRepositories", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* d.ask([{ installationId: 2, repoId: 7 }], T0);
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0 + 1);
      yield* d.ask([{ installationId: 1, repoId: 3 }], T0 + 2);
      yield* d.ask([{ installationId: 3, repoId: 4 }], T0 + 50);
      const units = yield* d.due(T0 + 10, 10, []);
      expect(
        units.map((u) => [u.ask.installationId, u.ask.repoId, u.covered.map((c) => c.repoId)]),
      ).toEqual([
        [2, 7, []],
        [1, 0, [3]],
      ]);
      expect((yield* d.due(T0 + 10, 1, [])).map((u) => u.ask.repoId)).toEqual([7]);
      expect(
        (yield* d.due(T0 + 10, 10, [{ installationId: 2, repoId: 7 }])).map((u) => u.ask.repoId),
      ).toEqual([0]);
      // A repository's ask past the limit is carried by its installation's all the same.
      expect((yield* d.due(T0 + 10, 2, []))[1]?.covered.map((c) => c.repoId)).toEqual([3]);
      expect(yield* Effect.flip(d.due(T0, 0, []))).toMatchObject({ _tag: "StoreError" });
      expect(yield* Effect.flip(d.due(T0, 101, []))).toMatchObject({ _tag: "StoreError" });
    }).pipe(Effect.provide(Services)),
  );

  it.effect("anInstallationCarriesAtMostMaxCoveredOfItsRepositories", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0);
      yield* d.ask(
        Array.from({ length: MAX_ASKS }, (_, i) => ({ installationId: 1, repoId: i + 1 })),
        T0,
      );
      yield* d.ask([{ installationId: 1, repoId: MAX_ASKS + 1 }], T0);
      const [unit] = yield* d.due(T0, 1, []);
      expect(unit?.covered).toHaveLength(MAX_COVERED);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("anAskInFlightOutlivesTheReadThatTookIt", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0);
      const [unit] = yield* d.due(T0, 10, []);
      if (unit === undefined) throw new Error("no unit");
      yield* d.retry([unit.ask], T0 - 1);
      const [again] = yield* d.due(T0, 10, []);
      if (again === undefined) throw new Error("no unit");
      expect(again.ask.tries).toBe(1);
      // Asked again while its read is in flight.
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0 + 5);
      yield* d.writeInstallation(account(1), Option.some([]), [again.ask], T0 + 7);
      expect(yield* asks()).toEqual([{ i: 1, r: 0, gen: 1, due: T0 + 7, tries: 0 }]);
      // The next read settles it.
      const [next] = yield* d.due(T0 + 7, 10, []);
      if (next === undefined) throw new Error("no unit");
      yield* d.settle([next.ask], T0 + 8);
      expect(yield* asks()).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aFailedReadWaitsUntilItsTimeAndCountsATry", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* d.ask([{ installationId: 1, repoId: 0 }], T0);
      const units = yield* d.due(T0, 10, []);
      yield* d.retry(
        units.map((u) => u.ask),
        T0 + 60_000,
      );
      expect(yield* d.due(T0 + 59_999, 10, [])).toEqual([]);
      expect((yield* d.due(T0 + 60_000, 10, []))[0]?.ask.tries).toBe(1);
      yield* d.retry([], T0);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRepositorysAskBecomesItsInstallations", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* d.ask([{ installationId: 1, repoId: 5 }], T0);
      const [unit] = yield* d.due(T0, 10, []);
      if (unit === undefined) throw new Error("no unit");
      yield* d.escalate(unit.ask, T0 + 1);
      expect(yield* asks()).toEqual([{ i: 1, r: 0, gen: 0, due: T0 + 1, tries: 0 }]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("oneRunHoldsUntilItLetsGoOrItsTimeEnds", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      expect(yield* d.hold("a", T0, T0 + 100)).toBe(true);
      expect(yield* d.hold("b", T0 + 99, T0 + 200)).toBe(false);
      yield* d.release("b");
      expect(yield* d.hold("b", T0 + 99, T0 + 200)).toBe(false);
      expect(yield* d.hold("b", T0 + 100, T0 + 200)).toBe(true);
      yield* d.release("a");
      expect(yield* d.hold("c", T0 + 150, T0 + 300)).toBe(false);
      yield* d.release("b");
      expect(yield* d.hold("c", T0 + 150, T0 + 300)).toBe(true);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("theScanAsksAPageAtATimeThenEveryKnownInstallation", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      const w = yield* Workspaces;
      expect(yield* d.scanPage).toBe(1);
      yield* d.askPage([1, 2], 2, T0);
      expect(yield* d.scanPage).toBe(2);
      expect(yield* Effect.flip(d.askPage([3], 0, T0))).toMatchObject({ _tag: "StoreError" });
      yield* w.saveWorkspaces([account(9)], T0);
      yield* w.setHasConfig(8, { repoId: 80, name: name("o8/a") }, true, T0);
      yield* w.setHasConfig(7, { repoId: 70, name: name("o7/a") }, true, T0);
      yield* w.forget(7, 70, T0);
      // What `forgetInstallation` deletes, kept without an account: asked for too.
      yield* exec(
        "INSERT INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at) VALUES ('installation:5', 'k', x'00', x'00', '', 'k', 0), ('instance', 'k', x'00', x'00', '', 'k', 0)",
      );
      yield* exec(
        "INSERT INTO workspace_settings (installation_id, kind, settings, updated_at) VALUES (4, 'review', '{}', 0)",
      );
      yield* exec("INSERT INTO fair_use (installation_id, kind, at) VALUES (3, 'pr', 0)");
      yield* d.askKnown(T0 + 1);
      expect(yield* d.scanPage).toBe(1);
      expect((yield* asks()).map((a) => [a.i, a.r, a.gen])).toEqual([
        [1, 0, 0],
        [2, 0, 0],
        [3, 0, 0],
        [4, 0, 0],
        [5, 0, 0],
        [8, 0, 0],
        [9, 0, 0],
      ]);
    }).pipe(Effect.provide(Services)),
  );
});

describe("Discovered writes", () => {
  it.effect("aListingIsWhatTheInstallationHasExactly", () =>
    Effect.gen(function* () {
      yield* listing(1, [shown(10, "o1/a"), shown(11, "o1/b", false, true)]);
      expect(yield* rows()).toEqual([
        { i: 1, r: 10, name: "o1/a", gone: 0, p: 0, c: 1, e: null },
        { i: 1, r: 11, name: "o1/b", gone: 0, p: 1, c: 0, e: null },
      ]);
      const [ws] = yield* exec("SELECT account FROM workspaces WHERE installation_id = 1");
      expect(ws).toEqual({ account: "o1" });
      // `b` left the installation; `c` came; `a` lost its file and went public... private.
      yield* listing(1, [shown(10, "o1/a", false, true), shown(12, "o1/c")]);
      expect(yield* rows()).toEqual([
        { i: 1, r: 10, name: "o1/a", gone: 0, p: 1, c: 0, e: null },
        { i: 1, r: 11, name: "o1/b", gone: 1, p: 1, c: 0, e: null },
        { i: 1, r: 12, name: "o1/c", gone: 0, p: 0, c: 1, e: null },
      ]);
      // An empty listing: the installation has none.
      yield* listing(1, []);
      expect((yield* rows()).every((r) => r.gone === 1)).toBe(true);
    }).pipe(Effect.provide(Services)),
  );

  // Rust: `a_repo_is_on_with_the_config_file_unless_overridden`, through a listing.
  it.effect("aRepoIsOnWithTheConfigFileUnlessOverridden", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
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
      yield* listing(1, [shown(1, "o/a"), shown(2, "o/b"), shown(3, "o/c")]);
      yield* w.setEnabled(1, { repoId: 1, name: name("o/a") }, Option.some(true), T0);
      // A swap of `a` and `b`, and `c` renamed to what nobody had.
      yield* listing(1, [shown(1, "o/b"), shown(2, "o/a"), shown(3, "o/d")]);
      expect((yield* rows()).map((r) => [r.r, r.name, r.gone, r.e])).toEqual([
        [1, "o/b", 0, 1],
        [2, "o/a", 0, null],
        [3, "o/d", 0, null],
      ]);
      // A chain: each takes the next one's name.
      yield* listing(1, [shown(1, "o/a"), shown(2, "o/d"), shown(3, "o/e")]);
      expect((yield* rows()).map((r) => [r.r, r.name])).toEqual([
        [1, "o/a"],
        [2, "o/d"],
        [3, "o/e"],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRepositoryDeletedAndMadeAgainUnderItsNameIsANewRow", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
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
      yield* listing(1, [shown(5, "o1/x")]);
      yield* w.setEnabled(1, { repoId: 5, name: name("o1/x") }, Option.some(true), T0);
      yield* listing(2, [shown(5, "o2/x"), shown(6, "o2/y")]);
      expect((yield* rows()).map((r) => [r.i, r.r, r.name, r.gone, r.e])).toEqual([
        [1, 5, "o1/x", 1, 1],
        [2, 5, "o2/x", 0, null],
        [2, 6, "o2/y", 0, null],
      ]);
      // Back: its row in the first installation is live again, its setting kept.
      yield* listing(1, [shown(5, "o1/x")]);
      expect((yield* rows()).map((r) => [r.i, r.r, r.gone, r.e])).toEqual([
        [1, 5, 0, 1],
        [2, 5, 1, null],
        [2, 6, 0, null],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  // Tenancy: an installation's listing writes its own rows, and retires another's only of the ids
  // it lists.
  it.effect("aListingTouchesNoOtherInstallationsRowItDoesNotList", () =>
    Effect.gen(function* () {
      yield* listing(2, [shown(20, "o2/a"), shown(21, "o1/a")]);
      yield* exec(
        "INSERT INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at) VALUES ('installation:2', 'k', x'00', x'00', '', 'k', 0)",
      );
      const before = yield* exec("SELECT * FROM repos WHERE installation_id = 2 ORDER BY repo_id");
      yield* listing(1, [shown(10, "o1/a"), shown(11, "o1/b")]);
      yield* listing(1, []);
      expect(yield* exec("SELECT * FROM repos WHERE installation_id = 2 ORDER BY repo_id")).toEqual(
        before,
      );
      expect(yield* exec("SELECT count(*) AS n FROM workspaces")).toEqual([{ n: 2 }]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aSuspendedInstallationsRepositoriesStayAsTheyAre", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* listing(1, [shown(10, "o1/a")]);
      yield* d.writeInstallation(account(1, "renamed"), Option.none(), [], T0);
      expect((yield* rows()).map((r) => [r.r, r.gone])).toEqual([[10, 0]]);
      expect(yield* exec("SELECT account FROM workspaces")).toEqual([{ account: "renamed" }]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aListingIsRefusedTypedWhenItCannotBeGitHubs", () =>
    Effect.gen(function* () {
      const typed = (repos: ReadonlyArray<Shown>) =>
        Effect.map(Effect.flip(listing(1, repos)), (e) => e._tag);
      expect(yield* typed([shown(1, "o/a"), shown(1, "o/b")])).toBe("StoreError");
      expect(yield* typed([shown(1, "o/a"), shown(2, "o/a")])).toBe("StoreError");
      expect(yield* typed([shown(0, "o/a")])).toBe("StoreError");
      expect(
        yield* typed(Array.from({ length: MAX_LISTED + 1 }, (_, i) => shown(i + 1, `o/r${i}`))),
      ).toBe("StoreError");
      expect(yield* rows()).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  // Held to D1's limits by the harness: the largest listing is one batch D1 takes.
  it.effect("theLargestListingIsOneBatchD1Takes", () =>
    Effect.gen(function* () {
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
      yield* listing(2, [shown(5, "o2/x")]);
      yield* d.ask([{ installationId: 1, repoId: 5 }], T0);
      const [unit] = yield* d.due(T0, 10, []);
      if (unit === undefined) throw new Error("no unit");
      expect(yield* d.writeRepository(1, shown(5, "o1/x", true, true), unit.ask, T0)).toBe(true);
      expect((yield* rows()).map((r) => [r.i, r.r, r.name, r.gone, r.p, r.c])).toEqual([
        [1, 5, "o1/x", 0, 1, 1],
        [2, 5, "o2/x", 1, 0, 1],
      ]);
      expect(yield* asks()).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  // One repository's read cannot say what became of another that holds its new name.
  it.effect("aRepositorysReadOfANameAnotherHoldsWritesNothingAndAsksTheInstallation", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* listing(1, [shown(1, "o/a"), shown(2, "o/b")]);
      yield* listing(3, [shown(9, "o3/z")]);
      const before = yield* rows();
      yield* d.ask([{ installationId: 1, repoId: 2 }], T0);
      const [unit] = yield* d.due(T0, 10, []);
      if (unit === undefined) throw new Error("no unit");
      // 2 is called `o/a` now: 1 was renamed, or deleted.
      expect(yield* d.writeRepository(1, shown(2, "o/a"), unit.ask, T0 + 1)).toBe(false);
      expect(yield* rows()).toEqual(before);
      expect(yield* asks()).toEqual([{ i: 1, r: 0, gen: 0, due: T0 + 1, tries: 0 }]);
      // A read of 9 under installation 1 with a name nobody there holds is the transfer's.
      yield* d.ask([{ installationId: 1, repoId: 9 }], T0);
      const units = yield* d.due(T0 + 1, 10, [{ installationId: 1, repoId: 0 }]);
      const nine = units.find((u) => u.ask.repoId === 9);
      if (nine === undefined) throw new Error("no unit");
      expect(yield* d.writeRepository(1, shown(9, "o/z"), nine.ask, T0 + 2)).toBe(true);
    }).pipe(Effect.provide(Services)),
  );
});
