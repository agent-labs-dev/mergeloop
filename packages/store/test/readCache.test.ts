// Ported from the tests in `crates/store/src/github.rs`, and tests of where SQLite differs.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber, RepoConfig } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  emptyRepoReads,
  fresh,
  type PrRead,
  type PrWrite,
  prFresh,
  ReadCache,
} from "../src/ReadCache.ts";
import { DAY, exec, MIN, Stores, T0 } from "./support.ts";

const yml: RepoConfig.ConfigText = { at: "legacy", text: Option.some("yml") };
const none: RepoConfig.ConfigText = { at: "current", text: Option.none() };

const write = (number: PrNumber, changes: number, node: Option.Option<unknown>): PrWrite => ({
  number,
  changes,
  node,
});

describe("ReadCache", () => {
  it.effect("aConfigReadFromBeforeItsPathWasKeptIsOfTheLegacyPath", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      yield* cache.githubReads(T0);
      yield* exec("UPDATE gh_repo SET config_read = 0, config = 'yml'");
      expect(yield* cache.configRead).toEqual(Option.some(yml));
      yield* exec("UPDATE gh_repo SET config = NULL");
      expect(yield* cache.configRead).toEqual(Option.some(none));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aChangeDuringAReadLeavesItStale", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      const start = yield* cache.githubReads(T0);
      expect(start).toEqual(emptyRepoReads);
      yield* cache.githubChanged({ kind: "repo" }, T0);
      yield* cache.saveConfigRead(start.changes, yml, T0);
      let reads = yield* cache.githubReads(T0 + 1);
      const config = Option.getOrThrow(reads.config);
      expect(config.value).toEqual(yml);
      expect(fresh(config, reads.changes, MIN)).toBe(false);
      yield* cache.saveConfigRead(reads.changes, none, T0 + 1);
      reads = yield* cache.githubReads(T0 + 2);
      const again = Option.getOrThrow(reads.config);
      expect(again.value).toEqual(none);
      expect(again.age).toBe(1);
      expect(fresh(again, reads.changes, MIN)).toBe(true);
      expect(fresh(again, reads.changes, 0)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  // Differs on purpose from `only_a_repo_the_queue_reads_keeps_its_changes`: the database is
  // that of a repo the queue runs, and its repo row is there from the start, so marks count from
  // the start.
  it.effect("marksCountFromTheStart", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      yield* cache.githubChanged({ kind: "repo" }, T0);
      yield* cache.githubChanged({ kind: "pr", number: 7 }, T0);
      yield* cache.githubChanged({ kind: "value", key: "checks:a" }, T0);
      const reads = yield* cache.githubReads(T0);
      expect(reads.changes).toBe(1);
      expect(reads.prs.map((p) => [p.number, p.changes, p.read, p.node])).toEqual([
        [7, 1, 0, Option.none()],
      ]);
      expect((yield* cache.githubValue("checks:a", T0)).changes).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aChangedPrReadsAgainAndOneNotQueuedGoes", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      yield* cache.githubReads(T0);
      yield* cache.savePrReads([write(1, 0, Option.some({ n: 1 }))]);
      // Labeled: a PR the queue had not read.
      yield* cache.githubChanged({ kind: "pr", number: 2 }, T0);
      yield* cache.githubChanged({ kind: "pr", number: 1 }, T0);
      let prs = (yield* cache.githubReads(T0 + 1000)).prs;
      expect(prs.map((p) => [p.number, p.changes, p.read, p.node])).toEqual([
        [1, 1, 0, Option.some({ n: 1 })],
        [2, 1, 0, Option.none()],
      ]);
      expect(prs.every((pr) => Option.getOrThrow(pr.changed) < MIN)).toBe(true);
      expect(prs.map((pr) => pr.changed)).toEqual([Option.some(1000), Option.some(1000)]);
      expect(prs.every((pr) => !prFresh(pr))).toBe(true);

      // PR 1 changed again while it was read: it stays, stale.
      yield* cache.githubChanged({ kind: "pr", number: 1 }, T0);
      yield* cache.savePrReads([write(1, 1, Option.none()), write(2, 1, Option.some({ n: 2 }))]);
      prs = (yield* cache.githubReads(T0)).prs;
      expect(prs.length).toBe(2);
      expect(prFresh(prs[0] as never)).toBe(false);
      expect(prFresh(prs[1] as never)).toBe(true);

      yield* cache.savePrReads([write(1, 2, Option.none())]);
      prs = (yield* cache.githubReads(T0)).prs;
      expect(prs.map((p) => p.number)).toEqual([2]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aValueReadsAgainOnceItsKeyChanges", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      const first = yield* cache.githubValue("checks:a", T0);
      expect(first).toEqual({ changes: 0, changed: Option.none(), read: Option.none() });
      yield* cache.saveGithubValue("checks:a", 0, "pending", T0);
      yield* cache.githubValue("ref:main", T0);
      let read = yield* cache.githubValue("checks:a", T0);
      expect(Option.map(read.read, (r) => [r.changes, r.value])).toEqual(
        Option.some([0, "pending"]),
      );
      expect(read.changed).toEqual(Option.none());

      // A key the queue has not read yet keeps when it changed.
      yield* cache.githubChanged({ kind: "value", key: "checks:b" }, T0);
      yield* cache.githubChanged({ kind: "value", key: "checks:a" }, T0);
      read = yield* cache.githubValue("checks:a", T0);
      expect([read.changes, Option.getOrThrow(read.read).changes]).toEqual([1, 0]);
      expect(Option.isSome(read.changed)).toBe(true);
      const unread = yield* cache.githubValue("checks:b", T0);
      expect([unread.changes, unread.read]).toEqual([1, Option.none()]);
      expect(Option.isSome(unread.changed)).toBe(true);
      expect((yield* cache.githubValue("ref:main", T0)).changes).toBe(0);

      yield* cache.githubChanged({ kind: "values_under", prefix: "" }, T0);
      expect((yield* cache.githubValue("checks:a", T0)).changes).toBe(2);
      expect((yield* cache.githubValue("ref:main", T0)).changes).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aKeyFirstReadAfterItsPrefixChangedKnowsWhen", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      yield* cache.githubReads(T0);
      yield* cache.githubChanged({ kind: "values_under", prefix: "ref:" }, T0);
      const moved = yield* cache.githubValue("ref:topic", T0 + 5);
      expect(moved.changed).toEqual(Option.some(5));
      const other = yield* cache.githubValue("checks:a", T0 + 5);
      expect(other.changed).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  // `a_prefix_mark_waits_for_a_first_read_under_way` held a row lock across two Postgres
  // connections. One object runs one call at a time, so what is left of it is that either order
  // of a prefix mark and a key's first read leaves the key changed.
  it.effect("aPrefixMarkAndAKeysFirstReadSeeEachOtherInEitherOrder", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      yield* cache.githubReads(T0);
      // First read, then the mark: the mark bumps the key.
      yield* cache.githubValue("ref:a", T0);
      yield* cache.githubChanged({ kind: "values_under", prefix: "ref:" }, T0 + 1);
      const a = yield* cache.githubValue("ref:a", T0 + 2);
      expect([a.changes, a.changed]).toEqual([1, Option.some(1)]);
      // The mark, then the first read: the key knows when.
      const b = yield* cache.githubValue("ref:b", T0 + 2);
      expect([b.changes, b.changed]).toEqual([0, Option.some(1)]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("readsNotMadeForAWhileArePruned", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      yield* cache.githubReads(T0);
      yield* cache.saveConfigRead(0, none, T0);
      for (const key of ["checks:old", "checks:new"]) {
        yield* cache.githubValue(key, T0);
        yield* cache.saveGithubValue(key, 0, true, T0);
      }
      yield* exec("UPDATE gh_values SET read_at = ? WHERE key = 'checks:old'", T0 - 2 * DAY);
      yield* exec("UPDATE gh_repo SET config_read_at = ?", T0 - 2 * DAY);
      // The old commit's checks. The repo stays, for its other read.
      expect(yield* cache.pruneGithubReads(DAY, T0)).toBe(1);
      const reads = yield* cache.githubValue("checks:new", T0);
      expect(Option.isSome(reads.read)).toBe(true);
      // Once its last read ages too, the repo goes, with its PRs and prefixes.
      yield* cache.savePrReads([write(1, 0, Option.some({}))]);
      yield* cache.githubChanged({ kind: "values_under", prefix: "ref:" }, T0);
      expect(yield* cache.pruneGithubReads(DAY, T0 + 2 * DAY)).toBe(2);
      expect(yield* cache.configRead).toEqual(Option.none());
      expect(yield* cache.githubReads(T0)).toEqual(emptyRepoReads);
      expect((yield* cache.githubValue("ref:x", T0)).changed).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  // Where SQLite differs from Postgres.

  it.effect("aPrefixIsNoPatternAndKeepsItsCase", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      yield* cache.githubReads(T0);
      for (const key of ["ref:a_b", "ref:aXb", "REF:a_b", "ref:%"])
        yield* cache.githubValue(key, T0);
      yield* cache.githubChanged({ kind: "values_under", prefix: "ref:a_" }, T0);
      yield* cache.githubChanged({ kind: "values_under", prefix: "ref:%" }, T0);
      const changes = yield* Effect.forEach(["ref:a_b", "ref:aXb", "REF:a_b", "ref:%"], (key) =>
        Effect.map(cache.githubValue(key, T0), (v) => v.changes),
      );
      expect(changes).toEqual([1, 0, 0, 1]);
      // A first read under a prefix compares the same way.
      expect((yield* cache.githubValue("REF:a_c", T0)).changed).toEqual(Option.none());
      expect((yield* cache.githubValue("ref:a_c", T0)).changed).toEqual(Option.some(0));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aRepoReadOnlyOnceIsPrunedByThatRead", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      // `greatest(NULL, t)` is `t` in Postgres: a repo with only its repository read is as old
      // as that read, not kept forever, nor pruned at once.
      yield* cache.githubReads(T0);
      yield* cache.saveRepositoryRead(0, [], {}, T0);
      expect(yield* cache.pruneGithubReads(DAY, T0 + DAY / 2)).toBe(0);
      expect(yield* cache.pruneGithubReads(DAY, T0 + 2 * DAY)).toBe(1);
      // Nothing left to clear: nothing counts.
      expect(yield* cache.pruneGithubReads(DAY, T0 + 4 * DAY)).toBe(0);
      // The count stays: a prune clears reads, never what they are measured against.
      expect((yield* cache.githubReads(T0)).changes).toBe(0);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aRepositoryReadKeepsJsonNullApartFromNoRead", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      yield* cache.githubReads(T0);
      yield* cache.saveRepositoryRead(3, null, { name: "r" }, T0);
      yield* cache.savePrReads([write(4, 0, Option.some(null))]);
      const reads = yield* cache.githubReads(T0);
      expect(Option.map(reads.repository, (r) => [r.changes, r.value])).toEqual(
        Option.some([3, [null, { name: "r" }]]),
      );
      expect(reads.prs[0]?.node).toEqual(Option.some(null));
    }).pipe(Effect.provide(Stores)),
  );

  // Counters never go back: a prune clears reads and keeps every count, and a row made after a
  // prune starts above every count it took.

  it.effect("aPruneDuringAPrReadLeavesItStaleAndKeepsTheMarkAfterIt", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      // The reviewer's sequence: reads start, a prune runs while GitHub is read, the read is
      // saved, then a webhook marks the PR.
      yield* cache.githubReads(T0);
      yield* cache.pruneGithubReads(DAY, T0);
      yield* cache.savePrReads([write(5, 0, Option.some({ n: 1 }))]);
      yield* cache.githubChanged({ kind: "pr", number: 5 }, T0 + 1);
      let pr = (yield* cache.githubReads(T0 + 2)).prs[0] as PrRead;
      expect([pr.number, pr.changes, pr.read, pr.changed]).toEqual([5, 1, 0, Option.some(1)]);
      expect(prFresh(pr)).toBe(false);

      // A PR read before a prune that took its row, saved after: stale, never fresh.
      yield* cache.savePrReads([write(5, 1, Option.some({ n: 2 }))]);
      expect(prFresh((yield* cache.githubReads(T0)).prs[0] as PrRead)).toBe(true);
      const began = 1;
      yield* cache.pruneGithubReads(0, T0 + 5);
      expect((yield* cache.githubReads(T0)).prs).toEqual([]);
      yield* cache.savePrReads([write(5, began, Option.some({ n: 3 }))]);
      pr = (yield* cache.githubReads(T0)).prs[0] as PrRead;
      expect([pr.changes, pr.read]).toEqual([2, 1]);
      expect(prFresh(pr)).toBe(false);
      // Marked between the prune and the save: stale too.
      yield* cache.pruneGithubReads(0, T0 + 6);
      yield* cache.githubChanged({ kind: "pr", number: 5 }, T0 + 6);
      yield* cache.savePrReads([write(5, 2, Option.some({ n: 4 }))]);
      pr = (yield* cache.githubReads(T0)).prs[0] as PrRead;
      expect(pr.changes).toBeGreaterThan(pr.read);
    }).pipe(Effect.provide(Stores)),
  );

  // The Rust has this hole too: a prune deleted the repo's row mid-read, and the recreated row
  // counted up from 0 to the count the read saved.
  it.effect("aRepositoryReadSavedAfterAPruneIsStaleOnceMarked", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      yield* cache.githubChanged({ kind: "repo" }, T0);
      yield* cache.githubChanged({ kind: "repo" }, T0);
      const began = (yield* cache.githubReads(T0)).changes;
      expect(began).toBe(2);
      expect(yield* cache.pruneGithubReads(DAY, T0 + 2 * DAY)).toBe(0);
      yield* cache.githubChanged({ kind: "repo" }, T0 + 2 * DAY);
      yield* cache.saveRepositoryRead(began, [], { name: "r" }, T0 + 2 * DAY);
      const reads = yield* cache.githubReads(T0 + 2 * DAY);
      const repository = Option.getOrThrow(reads.repository);
      expect([reads.changes, repository.changes]).toEqual([3, 2]);
      expect(fresh(repository, reads.changes, DAY)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aValueRemadeAfterAPruneIsStaleToAReadFromBefore", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      const began = (yield* cache.githubValue("checks:a", T0)).changes;
      yield* cache.pruneGithubReads(0, T0);
      const remade = yield* cache.githubValue("checks:a", T0);
      expect(remade.changes).toBeGreaterThan(began);
      yield* cache.saveGithubValue("checks:a", began, "pending", T0);
      const read = yield* cache.githubValue("checks:a", T0);
      expect(Option.map(read.read, (r) => r.changes === read.changes)).toEqual(Option.some(false));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("theRepoRowStays", () =>
    Effect.gen(function* () {
      const refused = yield* exec("DELETE FROM gh_repo").pipe(Effect.flip);
      expect(refused.reason._tag).toBe("ConstraintError");
      expect(String((refused.reason as { cause?: unknown }).cause)).toContain(
        "gh_repo keeps its row",
      );
      const [row] = (yield* exec("SELECT count(*) AS n FROM gh_repo")) as ReadonlyArray<{
        n: number;
      }>;
      expect(row?.n).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aPruneOfAgeZeroAtTheSameInstantClearsEverything", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      // A Worker's clock stands still within a step: as old as the cutoff is old enough.
      yield* cache.saveConfigRead(0, none, T0);
      yield* cache.githubValue("checks:a", T0);
      yield* cache.saveGithubValue("checks:a", 0, true, T0);
      expect(yield* cache.pruneGithubReads(0, T0)).toBe(2);
      expect(yield* cache.configRead).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aKeyOrPrefixWithANulIsRefused", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      // SQLite's `length()` stops at a NUL, so the prefix compare would fail on an exact match.
      for (const refused of [
        cache.githubValue("ref:a\u0000b", T0),
        cache.saveGithubValue("ref:a\u0000b", 0, 1, T0),
        cache.githubChanged({ kind: "value", key: "a\u0000" }, T0),
        cache.githubChanged({ kind: "values_under", prefix: "\u0000" }, T0),
      ]) {
        const e = yield* Effect.flip(refused);
        expect([e._tag, e.message]).toEqual(["StoreError", expect.stringContaining("NUL")]);
      }
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aValueJsonCannotHoldFailsAsAStoreError", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      yield* cache.githubValue("k", T0);
      // Typed failures, not a throw before the Effect runs.
      const value = yield* Effect.flip(cache.saveGithubValue("k", 0, 1n, T0));
      expect(value._tag).toBe("StoreError");
      const repo = yield* Effect.flip(cache.saveRepositoryRead(0, 1n, {}, T0));
      expect(repo._tag).toBe("StoreError");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aTimeOrCountThatIsNoNaturalNumberIsRefused", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      for (const refused of [
        cache.githubReads(1.5),
        cache.githubReads(-1),
        cache.pruneGithubReads(-1, T0),
        cache.saveConfigRead(0.5, none, T0),
      ]) {
        const e = yield* Effect.flip(refused);
        expect([e._tag, e.message]).toEqual(["StoreError", expect.stringContaining("integer")]);
      }
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aRepoRowPastTheSizeLimitIsRefusedBeforeItIsWritten", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      // CODEOWNERS files in the repository read, next to the config in the same row.
      yield* cache.saveConfigRead(
        0,
        { at: "current", text: Option.some("x".repeat(3_000_000)) },
        T0,
      );
      const repository = { codeowners: "y".repeat(5_000_000) };
      const e = yield* Effect.flip(cache.saveRepositoryRead(0, [], repository, T0));
      expect([e._tag, e.table]).toEqual(["StoreError", "gh_repo"]);
      expect(e.bytes).toBeGreaterThan(8_000_000);
      expect((yield* cache.githubReads(T0)).repository).toEqual(Option.none());
      // A PR's node alone can pass it too.
      const pr = yield* Effect.flip(
        cache.savePrReads([write(1, 0, Option.some("z".repeat(8_000_000)))]),
      );
      expect(pr.table).toBe("gh_prs");
    }).pipe(Effect.provide(Stores)),
  );
});
