// Round three of the review: each reproduction as the test that must pass, written first against
// the code it found wrong, on behaviour.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { Discovered, GONE_GRACE_MS, GONE_RECHECK_MS, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Db, exec, T0 } from "./support/db.ts";
import { harness, on } from "./support/harness.ts";

const HOUR = GONE_RECHECK_MS;
const DAY = 24 * HOUR;
const SMALL = { perPage: 2, maxListingPages: 3, configPerQuery: 2, appPerPage: 2 };
const name = (s: string) => Option.getOrThrow(RepoName.parse(s));

const goneAt = (id: number) =>
  Effect.map(
    exec("SELECT gone_at FROM installation_states WHERE installation_id = ?", id),
    (rows) => rows[0]?.gone_at ?? null,
  );

describe("round three", () => {
  // Blocker 1: GitHub's 200 is recorded, whatever fails after it.
  it.effect("anInstallationSeenAliveIsNotGoneThoughItsListingFails", () =>
    Effect.gen(function* () {
      const h = harness();
      const a = h.account("acme");
      h.install(a.id, 100);
      h.repo(a.id, "r1", { id: 1 });
      yield* h.ask(100, 0, T0);
      yield* h.drain({}, {}, T0);
      yield* h.secret(100);
      yield* h.ask(100, 0, T0 + 1000);
      yield* h.drain(on("installation", { status: 404 }), {}, T0 + 1000);
      expect(yield* goneAt(100)).toBe(T0 + 1000);
      // Seen alive; its listing rate limited.
      yield* h.ask(100, 0, T0 + DAY);
      yield* h.drain(
        on("listing", { status: 429, headers: { "retry-after": "60" } }),
        {},
        T0 + DAY,
      );
      expect(yield* goneAt(100)).toBe(null);
      // A week on, a moment's 404 deletes nothing.
      yield* h.ask(100, 0, T0 + GONE_GRACE_MS + HOUR);
      yield* h.drain(on("installation", { status: 404 }), {}, T0 + GONE_GRACE_MS + HOUR);
      expect(yield* h.secrets()).toEqual(["installation:100"]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 1: the grace is a streak of sightings; a gap starts it again.
  it.effect("twoAnswersAWeekApartWithNothingBetweenAreNoStreak", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.secret(9);
      yield* h.ask(9, 0, T0);
      yield* h.drain({}, {}, T0);
      yield* h.ask(9, 0, T0 + 8 * DAY);
      yield* h.drain({}, {}, T0 + 8 * DAY);
      expect(yield* h.secrets()).toEqual(["installation:9"]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 1: the streak belongs to the App that saw it.
  it.effect("anotherAppsStreakIsNotThisOnes", () =>
    Effect.gen(function* () {
      const h = harness({ appId: 42 });
      yield* h.secret(100);
      yield* h.ask(100, 0, T0);
      yield* h.drain({}, {}, T0, undefined, 42);
      // The operator changes Apps; App 99 is confirmed (its own installations listed), and its
      // first 404 starts its own streak.
      yield* exec("DELETE FROM reread_app");
      yield* exec("INSERT INTO reread_app (id, app_id) VALUES (1, 99)");
      yield* exec("UPDATE reread_runs SET held_until = 0");
      yield* h.ask(100, 0, T0 + GONE_GRACE_MS + HOUR);
      yield* Effect.exit(h.drain({}, {}, T0 + GONE_GRACE_MS + HOUR, undefined, 99));
      expect(yield* h.secrets()).toEqual(["installation:100"]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 1: what a 404 retired, a sighting brings back, for one too large to list too.
  it.effect("aTooLargeInstallationsRowsComeBackWhenItIsSeenAlive", () =>
    Effect.gen(function* () {
      const h = harness({
        sizes: { perPage: 2, maxListingPages: 2, configPerQuery: 2, appPerPage: 10 },
      });
      const w = yield* Workspaces;
      const a = h.account("big");
      h.install(a.id, 100);
      for (let i = 1; i <= 5; i++) h.repo(a.id, `r${i}`, { id: i });
      yield* w.setEnabled(100, { repoId: 1, name: name("big/r1") }, Option.some(true), T0);
      yield* w.setEnabled(100, { repoId: 2, name: name("big/r2") }, Option.some(true), T0);
      yield* h.ask(100, 0, T0);
      yield* h.drain(on("installation", { status: 404 }), {}, T0);
      expect(yield* h.live()).toEqual([]);
      yield* h.drain({}, {}, T0 + HOUR);
      expect(yield* h.live()).toEqual(["100/1 big/r1", "100/2 big/r2"]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 1: forgetting settles its ask at the generation it read.
  it.effect("forgettingKeepsAnAskThatCameWhileItRead", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.secret(100);
      let at = T0;
      for (; at <= T0 + GONE_GRACE_MS + DAY; at += 6 * HOUR) {
        yield* h.ask(100, 0, at);
        yield* h.drain({}, {}, at);
        if ((yield* h.secrets()).length === 0) break;
      }
      // Its last read: an ask comes while GitHub answers.
      const d = yield* Discovered;
      yield* h.secret(100);
      yield* h.ask(100, 0, at + HOUR);
      yield* h.drain(
        {
          after: (r) =>
            r.kind === "installation"
              ? Effect.orDie(d.ask([{ installationId: 100, repoId: 0 }], at + HOUR))
              : Effect.void,
        },
        {},
        at + HOUR,
      );
      expect(yield* h.asks()).toEqual(["100/0"]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 2: a listing read again with nothing done is a try; the rows it cannot confirm rotate;
  // its listed repositories' asks are settled.
  it.effect("aListingThatCannotConfirmBacksOffRotatesAndSettlesWhatItWrote", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      const w = yield* Workspaces;
      const o = h.account("o");
      h.install(o.id, 1);
      for (const n of ["b", "c", "d"]) h.repo(o.id, n);
      yield* h.ask(1, 0, T0);
      yield* h.drain({}, {}, T0);
      // Two live rows the listing lacks: one GitHub will not answer for (451), one gone.
      yield* w.setEnabled(1, { repoId: 50, name: name("o/a") }, Option.some(true), T0);
      yield* w.setEnabled(1, { repoId: 51, name: name("o/zz") }, Option.some(true), T0);
      yield* h.ask(1, 0, T0 + 1);
      yield* h.ask(1, 1, T0 + 1);
      const blocked = {
        at: (r: { path: string }) => (r.path === "/repos/o/a" ? { status: 451 } : undefined),
      };
      yield* h.drain(blocked, { confirmCap: 1 }, T0 + 1);
      const asks = yield* exec("SELECT repository AS r, tries, due_at FROM reread_asks ORDER BY 2");
      expect(asks.map((a) => [a.r, a.tries])).toEqual([[0, 1]]);
      expect(Number(asks[0]?.due_at)).toBeGreaterThan(T0 + 2);
      const due = Number(asks[0]?.due_at);
      yield* h.drain(blocked, { confirmCap: 1 }, due);
      expect(yield* h.gone()).toContain("1/51");
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 2: a rate limit while confirming stops the run, the ask untouched.
  it.effect("aRateLimitWhileConfirmingStopsTheRun", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      const w = yield* Workspaces;
      const o = h.account("o");
      h.install(o.id, 1);
      for (const n of ["b", "c", "d"]) h.repo(o.id, n);
      yield* h.ask(1, 0, T0);
      yield* h.drain({}, {}, T0);
      yield* w.setEnabled(1, { repoId: 51, name: name("o/zz") }, Option.some(true), T0);
      yield* h.ask(1, 0, T0 + 1);
      const before = yield* exec("SELECT * FROM reread_asks");
      const drained = yield* h.drain(
        {
          at: (r) =>
            r.path === "/repos/o/zz" ? { status: 429, headers: { "retry-after": "9" } } : undefined,
        },
        {},
        T0 + 1,
      );
      expect(Option.isSome(drained.rateLimitedUntil)).toBe(true);
      expect(yield* h.gone()).toEqual([]);
      expect(yield* exec("SELECT * FROM reread_asks")).toEqual(before);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 2: a rate limit on a repository's read after a failure stops; it does not escalate.
  it.effect("aRateLimitOnARepositorysSecondTryStops", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1, 0, T0);
      yield* h.drain({}, {}, T0);
      yield* h.ask(1, 1, T0 + 1);
      yield* exec("UPDATE reread_asks SET tries = 1");
      const drained = yield* h.drain(
        on("repo", { status: 429, headers: { "retry-after": "9" } }),
        {},
        T0 + 1,
      );
      expect(Option.isSome(drained.rateLimitedUntil)).toBe(true);
      expect(yield* h.asks()).toEqual(["1/1 tries 1"]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 3: the store refusing a unit's write is that unit's failure; the run goes on.
  it.effect("aListingThatShowsANameTwiceIsItsUnitsFailure", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      const o = h.account("o");
      h.install(o.id, 1);
      const [r1, , r3] = [h.repo(o.id, "a"), h.repo(o.id, "b"), h.repo(o.id, "c")];
      const p = h.account("p");
      h.install(p.id, 2);
      h.repo(p.id, "x", { id: 9 });
      yield* h.ask(1, 0, T0 - 2);
      yield* h.ask(2, 0, T0 - 1);
      let swapped = false;
      const drained = yield* h.drain({
        after: (r) =>
          Effect.sync(() => {
            if (r.kind === "listing" && !swapped) {
              swapped = true;
              r1.name = "d";
              r3.name = "a";
            }
          }),
      });
      expect([drained.retried, drained.written]).toEqual([1, 1]);
      expect(yield* h.asks()).toEqual(["1/0 tries 1"]);
    }).pipe(Effect.provide(Db)),
  );

  // A node GitHub will not resolve, with no error, is unknown: its config file kept.
  it.effect("aNodeGitHubWillNotResolveKeepsItsConfig", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      const r = h.repo(o.id, "a");
      yield* h.ask(1, 0, T0);
      yield* h.drain({}, {}, T0);
      r.forbidden = true;
      r.silent = true;
      r.config = false;
      yield* h.ask(1, 0, T0 + 1);
      yield* h.drain({}, {}, T0 + 1);
      expect(yield* h.live()).toEqual(["1/1 o/a +config"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("releaseClearsTheHolder", () =>
    Effect.gen(function* () {
      const d = yield* Discovered;
      yield* d.hold("run", 42, T0, T0 + 1000);
      yield* d.release("run");
      const write = yield* Effect.exit(
        d.sawAlive(
          "run",
          { installationId: 1, account: "o", accountType: "Organization", avatarUrl: "" },
          false,
          T0,
        ),
      );
      expect(write._tag).toBe("Failure");
      expect(yield* exec("SELECT * FROM workspaces")).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // What protects the first run after the migration: its App confirmed, or nothing done.
  it.effect("aFirstRunWhoseAppListsNoKnownInstallationDoesNothing", () =>
    Effect.gen(function* () {
      const h = harness({ unclaimed: true });
      const w = yield* Workspaces;
      for (const id of [100, 200]) {
        yield* h.secret(id);
        yield* w.setEnabled(id, { repoId: id, name: name(`t${id}/a`) }, Option.some(true), T0);
        yield* h.ask(id, 0, T0);
      }
      const before = yield* exec("SELECT * FROM repos ORDER BY 1, 2");
      // Wrong credentials: an App that lists none of them (it has installations of its own).
      h.install(h.account("other").id, 7);
      const e = yield* Effect.flip(h.drain());
      expect(e.reason).toContain("lists none of the 2 installations");
      expect(h.kinds()).toEqual(["appPage"]);
      expect(yield* exec("SELECT * FROM repos ORDER BY 1, 2")).toEqual(before);
      expect(yield* exec("SELECT * FROM reread_app")).toEqual([]);
      expect(yield* exec("SELECT * FROM installation_states")).toEqual([]);
      expect(yield* h.asks()).toEqual(["100/0", "200/0"]);
      const scanned = yield* Effect.flip(h.scan({}, 100, T0 + 1));
      expect(scanned.reason).toContain("lists none");
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aFirstRunWhoseAppListsAKnownInstallationClaimsItAndGoesOn", () =>
    Effect.gen(function* () {
      const h = harness({ unclaimed: true, sizes: SMALL });
      // Known: 3, on the App's second page.
      for (let n = 1; n <= 3; n++) h.install(h.account(`o${n}`).id, n);
      yield* h.secret(3);
      yield* h.ask(3, 0, T0);
      const drained = yield* h.drain();
      expect(drained.written).toBe(1);
      expect(h.kinds().slice(0, 2)).toEqual(["appPage", "appPage"]);
      expect(yield* exec("SELECT app_id FROM reread_app")).toEqual([{ app_id: 42 }]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aFirstRunOfAnEmptyWorkspaceClaimsItsApp", () =>
    Effect.gen(function* () {
      const h = harness({ unclaimed: true });
      h.install(h.account("o").id, 1);
      yield* h.scan();
      expect(yield* exec("SELECT app_id FROM reread_app")).toEqual([{ app_id: 42 }]);
      expect(yield* h.asks()).toEqual(["1/0"]);
    }).pipe(Effect.provide(Db)),
  );

  // Narrowing a selection from many to few: retired at `CONFIRM_CAP` a run.
  it.effect("aNarrowedSelectionIsRetiredAtTheCapARun", () =>
    Effect.gen(function* () {
      const h = harness({
        sizes: { perPage: 2, maxListingPages: 50, configPerQuery: 50, appPerPage: 2 },
      });
      const o = h.account("o");
      const i = h.install(o.id, 1, { all: false });
      const repos = Array.from({ length: 30 }, (_, n) => h.repo(o.id, `r${n}`));
      for (const r of repos) i.selected.add(r.id);
      yield* h.ask(1, 0, T0);
      yield* h.drain({}, {}, T0);
      for (const r of repos.slice(5)) i.selected.delete(r.id);
      yield* h.ask(1, 0, T0 + 1);
      const runs = yield* h.follow(T0 + DAY, { confirmCap: 10 });
      expect(yield* h.gone()).toHaveLength(25);
      expect(runs.runs).toBe(3);
    }).pipe(Effect.provide(Db)),
  );

  // From the third review's mutation pass: a lacking row whose name no repository could have is
  // retired; a unit carrying none of its repositories' asks is a run's size like any other.
  it.effect("aLackingRowWithANameNoRepositoryCouldHaveIsRetired", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      const o = h.account("o");
      h.install(o.id, 1);
      for (const n of ["b", "c", "d"]) h.repo(o.id, n);
      yield* h.ask(1, 0, T0);
      yield* h.drain({}, {}, T0);
      yield* exec("INSERT INTO repos (installation_id, repo_id, name) VALUES (1, 77, '~77')");
      yield* h.ask(1, 0, T0 + 1);
      yield* h.drain({}, {}, T0 + 1);
      expect(yield* h.gone()).toEqual(["1/77"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRunCarryingNoRepositoryAsksIsAllowed", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1, 0, T0);
      yield* h.ask(1, 1, T0);
      const drained = yield* h.drain({}, { covered: 0 }, T0);
      expect(drained.written).toBe(2);
    }).pipe(Effect.provide(Db)),
  );
});
