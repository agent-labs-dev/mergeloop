// Ported from the `Store` tests in `crates/store/src/lib.rs` that exercise the workspace's
// history reads, over projection rows written as the repository objects will write them, and
// tests of where SQLite and the projections differ from Postgres.
import { describe, expect, it } from "@effect/vitest";
import { Steps } from "@mergeloop/core";
import type { StoreError } from "@mergeloop/store/errors";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Statement from "effect/sql/Statement";
import { type ExitQuery, everything, History, interpolate, type Slice } from "../src/History.ts";
import { Projection } from "../src/Projection.ts";
import { anHourWaiting, by, event, exit, repo, summary } from "./fixtures.ts";
import { DAY, exec, HOUR, Services, T0 } from "./support.ts";

const A = 101;
const B = 102;
const inRepo = (repoId: number): Slice => ({ ...everything, repoId: Option.some(repoId) });
const byLogin = (login: string): Slice => ({ ...everything, author: Option.some(login) });

const query: ExitQuery = {
  installationId: 1,
  slice: everything,
  outcomes: [],
  days: Option.some(30),
  before: Option.none(),
  limit: 10,
  pr: Option.none(),
};

const runs = (stats: ReadonlyArray<{ readonly runs: number }>) =>
  stats.reduce((n, s) => n + s.runs, 0);

const run = ", $0.50, by claude-opus-5-5 at high effort";

describe("History", () => {
  it.effect("spendsAreTheAgentRunsOfTheWindow", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      yield* repo(1, B, "o/b");
      yield* (yield* Projection).apply([
        event(A, 1, 1, "resolved", `x.rs in 3 turns${run}`),
        event(A, 2, 1, "fix", `2 turns${run}`),
        event(A, 3, 1, "fixing", "ci"),
        event(A, 4, 1, "unfixed", `5 turns${run}`),
        event(B, 1, 2, "fix", "4 turns"),
        event(A, 5, 3, "fix", "9 turns", T0 - 40 * DAY),
      ]);
      // Rust listed the runs and the dashboard summed them; here they come summed.
      expect(
        runs(yield* Effect.map(history.spendStats(1, everything, 30, T0), (g) => g.rows)),
      ).toBe(4);
      const onlyA = yield* Effect.map(history.spendStats(1, inRepo(A), 30, T0), (g) => g.rows);
      expect(onlyA.map((s) => [s.model, s.effort, s.task, s.runs, s.failed])).toEqual([
        [Option.some("claude-opus-5-5"), Option.some("high"), "fix", 2, 1],
        [Option.some("claude-opus-5-5"), Option.some("high"), "rebase", 1, 0],
      ]);
      expect(onlyA.map((s) => [s.turns, s.costUsd, s.unpriced])).toEqual([
        [7, 1, 0],
        [3, 0.5, 0],
      ]);
      // A run from before the job named its model: a group of its own, unpriced.
      const b = yield* Effect.map(history.spendStats(1, inRepo(B), 30, T0), (g) => g.rows);
      expect(b.map((s) => [s.model, s.task, s.runs, s.turns, s.costUsd, s.unpriced])).toEqual([
        [Option.none(), "fix", 1, 4, 0, 1],
      ]);
      expect(yield* Effect.map(history.spendStats(2, everything, 30, T0), (g) => g.rows)).toEqual(
        [],
      );
    }).pipe(Effect.provide(Services)),
  );

  it.effect("exitsKeepThePrAndItsTimeInTheQueue", () =>
    Effect.gen(function* () {
      const history = yield* History;
      const projection = yield* Projection;
      yield* repo(1, A, "o/a");
      yield* repo(1, B, "o/b");
      const fixIt = summary({ title: "Fix it" });
      const waited = anHourWaiting(T0);
      yield* projection.apply([
        exit(A, 1, 1, "merged", {
          detail: "abc",
          summary: fixIt,
          enqueuedAt: T0 - HOUR,
          steps: waited,
          at: T0,
        }),
        exit(B, 1, 2, "ejected", {
          detail: "no",
          summary: fixIt,
          head: "h2",
          enqueuedAt: T0,
          steps: Steps.stepTimes([[T0 / 1000, "enqueued"]]),
          at: T0 + 1,
        }),
        // Ejected before it joined.
        exit(B, 2, 3, "ejected", { detail: "fork", summary: fixIt, at: T0 + 2 }),
        exit(B, 3, 4, "dequeued", { summary: fixIt, at: T0 + 3 }),
      ]);
      const prs = (q: ExitQuery) =>
        Effect.map(history.exits(q, T0 + 10), (exits) => exits.map((e) => e.pr));

      const exits = yield* history.exits(query, T0 + 10);
      expect(exits.map((e) => e.pr)).toEqual([4, 3, 2, 1]);
      const [, three, two, one] = exits as [
        (typeof exits)[0],
        (typeof exits)[0],
        (typeof exits)[0],
        (typeof exits)[0],
      ];
      expect(one.summary).toEqual(fixIt);
      expect(one.detail).toBe("abc");
      expect(one.repo).toBe("o/a");
      expect(one.head).toEqual(Option.none());
      expect(two.head).toEqual(Option.some("h2"));
      expect(one.enqueuedAt).toEqual(Option.some("2026-12-08T11:00:00.000Z"));
      expect(three.enqueuedAt).toEqual(Option.none());
      expect(three.steps).toEqual(Option.none());
      const waitedSecs = Option.getOrThrow(one.steps).waiting ?? 0;
      expect(waitedSecs).toBe(3600);

      const steps = yield* history.stepStats(1, everything, 30, T0 + 10);
      expect(steps.map((s) => s.step)).toEqual(Steps.ALL);
      // The percentile comes back from Postgres, which can round the last digit differently.
      expect(Math.abs((steps[0]?.p50Secs ?? 0) - waitedSecs)).toBeLessThan(1e-6);
      expect(yield* history.stepStats(1, inRepo(B), 30, T0 + 10)).toEqual([]);
      expect(yield* prs({ ...query, slice: inRepo(A) })).toEqual([1]);
      expect(yield* prs({ ...query, outcomes: ["ejected"] })).toEqual([3, 2]);
      expect(yield* prs({ ...query, before: Option.some(three.id), limit: 1 })).toEqual([2]);
      expect(yield* prs({ ...query, installationId: 2 })).toEqual([]);
      expect(yield* prs({ ...query, slice: inRepo(B), pr: Option.some(3) })).toEqual([3]);

      const stats = yield* Effect.map(
        history.exitStats(1, everything, 30, 0, T0 + 10),
        (g) => g.rows,
      );
      expect(
        stats.map((s) => [
          Option.getOrNull(Option.map(s.repo, (r) => r.name)),
          s.merged,
          s.ejected,
          s.removed,
        ]),
      ).toEqual([
        ["o/a", 1, 0, 0],
        ["o/b", 0, 2, 1],
        [null, 1, 2, 1],
      ]);
      expect(stats[0]?.p50Secs).toEqual(Option.some(3600));
      expect(stats[1]?.p50Secs).toEqual(Option.none());
      // Nothing the 30 days before: only the row for every repo, empty.
      const before = yield* Effect.map(
        history.exitStats(1, everything, 60, 30, T0 + 10),
        (g) => g.rows,
      );
      expect(before.map((s) => [s.repo, s.merged])).toEqual([[Option.none(), 0]]);

      expect(yield* history.mergedByDay(1, everything, 3, T0 + 10)).toEqual([0, 0, 1]);
      expect(yield* history.mergedByDay(1, inRepo(B), 2, T0 + 10)).toEqual([0, 0]);

      // Only the repos a user can read.
      const withinB: Slice = { ...everything, within: Option.some([B]) };
      expect(yield* prs({ ...query, slice: withinB })).toEqual([4, 3, 2]);
      const inB = yield* Effect.map(history.exitStats(1, withinB, 30, 0, T0 + 10), (g) => g.rows);
      expect(
        inB.map((s) => [Option.getOrNull(Option.map(s.repo, (r) => r.name)), s.merged]),
      ).toEqual([
        ["o/b", 0],
        [null, 0],
      ]);
      expect(yield* history.stepStats(1, withinB, 30, T0 + 10)).toEqual([]);
      expect(yield* history.mergedByDay(1, withinB, 3, T0 + 10)).toEqual([0, 0, 0]);

      // PR 2 joined again, and left again: its last exit counts.
      yield* projection.apply([
        exit(B, 4, 2, "merged", { detail: "def", summary: fixIt, enqueuedAt: T0, at: T0 + 5 }),
      ]);
      const last = yield* history.lastExits(1, B, [2, 3, 9]);
      expect(last.map((e) => [e.pr, e.outcome, e.detail])).toEqual([
        [2, "merged", "def"],
        [3, "ejected", "fork"],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("metricsSliceByAuthor", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      yield* repo(1, B, "o/b");
      yield* (yield* Projection).apply([
        event(A, 1, 1, "fix", `2 turns${run}`),
        exit(A, 2, 1, "merged", {
          detail: "abc",
          summary: by("ann", "old"),
          enqueuedAt: T0 - HOUR,
          steps: anHourWaiting(T0),
          at: T0,
        }),
        exit(B, 1, 2, "ejected", {
          detail: "no",
          summary: by("ann", "new"),
          enqueuedAt: T0,
          at: T0 + 1,
        }),
        event(B, 2, 3, "fix", `4 turns${run}`),
        exit(B, 3, 3, "merged", {
          detail: "def",
          summary: by("bob", "b"),
          enqueuedAt: T0,
          at: T0 + 2,
        }),
        // A deleted account counts in every repo's numbers, but for no developer.
        exit(B, 4, 4, "dequeued", { at: T0 + 3 }),
        // A run on a PR still in the queue has no author yet.
        event(B, 5, 5, "fix", `1 turns${run}`),
      ]);
      const now = T0 + 10;
      const devs = yield* Effect.map(history.developerStats(1, everything, 30, now), (g) => g.rows);
      expect(devs.map((d) => [d.author.login, d.merged, d.ejected, d.removed])).toEqual([
        ["ann", 1, 1, 0],
        ["bob", 1, 0, 0],
      ]);
      expect(devs[0]?.author.avatarUrl).toBe("new");
      const inB = yield* Effect.map(history.developerStats(1, inRepo(B), 30, now), (g) => g.rows);
      expect(inB.map((d) => [d.author.login, d.merged])).toEqual([
        ["ann", 0],
        ["bob", 1],
      ]);
      const anns = yield* Effect.map(
        history.exitStats(1, byLogin("ann"), 30, 0, now),
        (g) => g.rows,
      );
      expect(
        anns.map((s) => [Option.getOrNull(Option.map(s.repo, (r) => r.name)), s.merged, s.ejected]),
      ).toEqual([
        ["o/a", 1, 0],
        ["o/b", 0, 1],
        [null, 1, 1],
      ]);
      const exits = yield* history.exits({ ...query, slice: byLogin("bob") }, now);
      expect(exits.map((e) => e.pr)).toEqual([3]);
      expect(yield* history.mergedByDay(1, byLogin("bob"), 2, now)).toEqual([0, 1]);
      expect(yield* history.stepStats(1, byLogin("nobody"), 30, now)).toEqual([]);
      expect((yield* history.stepStats(1, byLogin("ann"), 30, now)).length).toBe(5);
      expect(
        runs(yield* Effect.map(history.spendStats(1, everything, 30, now), (g) => g.rows)),
      ).toBe(3);
      const turns = (slice: Slice) =>
        Effect.map(
          Effect.map(history.spendStats(1, slice, 30, now), (g) => g.rows),
          (s) => s.map((x) => [x.runs, x.turns]),
        );
      expect(yield* turns(byLogin("ann"))).toEqual([[1, 2]]);
      expect(yield* turns(byLogin("bob"))).toEqual([[1, 4]]);
    }).pipe(Effect.provide(Services)),
  );

  // New, and where SQLite differs from Postgres.

  it("percentileContInterpolatesAsPostgres", () => {
    const of = (values: ReadonlyArray<number>, p: number) =>
      interpolate(values.length, new Map(values.map((v, i) => [i + 1, v])), p);
    expect(of([], 0.5)).toBeNull();
    expect(of([7], 0.95)).toBe(7);
    expect(of([1, 2, 3, 4], 0.5)).toBe(2.5);
    // Postgres 17's `float8_lerp` source, `lo + pct * (hi - lo)`, for p95 too: `0.95 * 3` is
    // 2.8499999999999996 in a double. Postgres's result can differ in the last digit where its
    // build fuses the multiply and add (arm64 does): that is the build, not the formula.
    expect(of([1, 2, 3, 4], 0.95)).toBe(3.8499999999999996);
    // Where `hi - (1 - pct) * (hi - lo)` would differ in the last digit: the formula is pinned.
    expect(of([0.1, 2.2], 0.95)).toBe(2.0949999999999998);
    expect(of([0.3, 0.9], 0.95)).toBe(0.8700000000000001);
  });

  it.effect("statisticsOfAnEmptyWindowAndOfOneRow", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      const empty = yield* Effect.map(history.exitStats(1, everything, 30, 0, T0), (g) => g.rows);
      expect(empty).toEqual([
        {
          repo: Option.none(),
          merged: 0,
          ejected: 0,
          removed: 0,
          p50Secs: Option.none(),
          p95Secs: Option.none(),
        },
      ]);
      expect(
        yield* Effect.map(history.developerStats(1, everything, 30, T0), (g) => g.rows),
      ).toEqual([]);
      expect(yield* history.stepStats(1, everything, 30, T0)).toEqual([]);
      expect(yield* history.mergedByDay(1, everything, 0, T0)).toEqual([]);
      expect(yield* Effect.map(history.spendStats(1, everything, 30, T0), (g) => g.rows)).toEqual(
        [],
      );

      yield* (yield* Projection).apply([
        exit(A, 1, 1, "merged", {
          summary: by("ann"),
          enqueuedAt: T0 - 90_500,
          steps: { waiting: 90.5 },
          at: T0,
        }),
      ]);
      const one = yield* Effect.map(history.exitStats(1, everything, 30, 0, T0 + 1), (g) => g.rows);
      expect(one.map((s) => [s.p50Secs, s.p95Secs])).toEqual([
        [Option.some(90.5), Option.some(90.5)],
        [Option.some(90.5), Option.some(90.5)],
      ]);
      expect(yield* history.stepStats(1, everything, 30, T0 + 1)).toEqual([
        { step: "waiting", meanSecs: 90.5, p50Secs: 90.5, p95Secs: 90.5 },
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aMergedExitThatNeverJoinedCountsButHasNoTime", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      // `percentile_cont` skips a NULL time, as `count(*)` does not.
      yield* (yield* Projection).apply([
        exit(A, 1, 1, "merged", { at: T0 }),
        exit(A, 2, 2, "merged", { enqueuedAt: T0 - 10_000, at: T0 }),
      ]);
      const [repoStats] = yield* Effect.map(
        history.exitStats(1, everything, 30, 0, T0 + 1),
        (g) => g.rows,
      );
      expect([repoStats?.merged, repoStats?.p50Secs]).toEqual([2, Option.some(10)]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("exitsInTheSameMillisecondPageWithoutLosingOne", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      yield* repo(1, B, "o/b");
      // A Worker's clock stands still within a request: every exit at T0.
      yield* (yield* Projection).apply([
        exit(A, 1, 1, "merged"),
        exit(A, 2, 2, "merged"),
        exit(B, 1, 3, "merged"),
        exit(B, 2, 4, "merged"),
      ]);
      const seen: Array<number> = [];
      let before = Option.none<number>();
      for (let i = 0; i < 5; i++) {
        const page = yield* history.exits({ ...query, before, limit: 1 }, T0 + 1);
        const [first] = page;
        if (first === undefined) break;
        seen.push(first.pr);
        before = Option.some(first.id);
      }
      expect(seen).toEqual([4, 3, 2, 1]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aMergeAtMidnightCountsForTheDayItStarts", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      const midnight = Math.floor(T0 / DAY) * DAY;
      yield* (yield* Projection).apply([
        exit(A, 1, 1, "merged", { at: midnight }),
        exit(A, 2, 2, "merged", { at: midnight - 1 }),
        // Before the window.
        exit(A, 3, 3, "merged", { at: midnight - 2 * DAY - 1 }),
      ]);
      expect(yield* history.mergedByDay(1, everything, 2, T0)).toEqual([1, 1]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("authorsAndOutcomesCompareExactly", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      yield* (yield* Projection).apply([exit(A, 1, 1, "merged", { summary: by("Ann") })]);
      // Postgres's `=` on text: no case folding, no pattern.
      expect(yield* history.exits({ ...query, slice: byLogin("ann") }, T0)).toEqual([]);
      expect(yield* history.exits({ ...query, slice: byLogin("%") }, T0)).toEqual([]);
      expect(yield* history.exits({ ...query, outcomes: ["MERGED"] }, T0)).toEqual([]);
      expect((yield* history.exits({ ...query, slice: byLogin("Ann") }, T0)).length).toBe(1);
    }).pipe(Effect.provide(Services)),
  );

  // A deliberate choice, as in `@mergeloop/store`: code point order, not Postgres's locale's.
  it.effect("reposAndDevelopersSortByCodePoint", () =>
    Effect.gen(function* () {
      const history = yield* History;
      const names = ["o/b", "o/B", "o/a", "o/é"];
      for (const [i, n] of names.entries()) yield* repo(1, 200 + i, n);
      yield* (yield* Projection).apply(
        names.map((n, i) => exit(200 + i, 1, 1, "merged", { summary: by(n.slice(2)) })),
      );
      const stats = yield* Effect.map(
        history.exitStats(1, everything, 30, 0, T0 + 1),
        (g) => g.rows,
      );
      expect(stats.map((s) => Option.getOrNull(Option.map(s.repo, (r) => r.name)))).toEqual([
        "o/B",
        "o/a",
        "o/b",
        "o/é",
        null,
      ]);
      const devs = yield* Effect.map(
        history.developerStats(1, everything, 30, T0 + 1),
        (g) => g.rows,
      );
      expect(devs.map((d) => d.author.login)).toEqual(["B", "a", "b", "é"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("theWindowIsWholeDaysOfMilliseconds", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      // `make_interval(days => 30)` from a UTC `now()`: exactly 30 × 24 hours, the edge out.
      yield* (yield* Projection).apply([
        exit(A, 1, 1, "merged", { at: T0 - 30 * DAY }),
        exit(A, 2, 2, "merged", { at: T0 - 30 * DAY + 1 }),
      ]);
      expect((yield* history.exits(query, T0)).map((e) => e.pr)).toEqual([2]);
      const [all] = yield* Effect.map(history.exitStats(1, everything, 30, 0, T0), (g) => g.rows);
      expect(all?.merged).toBe(1);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("lastExitsTakesMorePrsThanAStatementHasParameters", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      yield* (yield* Projection).apply(
        [1, 120, 250].map((pr, i) => exit(A, i + 1, pr, "dequeued")),
      );
      const prs = Array.from({ length: 250 }, (_, i) => i + 1);
      expect((yield* history.lastExits(1, A, prs)).map((e) => e.pr)).toEqual([1, 120, 250]);
      expect(yield* history.lastExits(1, A, [])).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aNegativeOrFractionalLimitIsRefused", () =>
    Effect.gen(function* () {
      const history = yield* History;
      const calls: ReadonlyArray<Effect.Effect<unknown, StoreError>> = [
        history.exits({ ...query, limit: -1 }, T0),
        history.exits({ ...query, days: Option.some(1.5) }, T0),
        history.mergedByDay(1, everything, -1, T0),
        history.stepStats(1, everything, 30, T0 + 0.5),
      ];
      for (const refused of calls) {
        const e = yield* Effect.flip(refused);
        expect([e._tag, e.message]).toEqual(["StoreError", expect.stringContaining("integer")]);
      }
    }).pipe(Effect.provide(Services)),
  );

  it.effect("reposNamedAreTheInstallationsLiveReposByExactName", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      yield* repo(1, B, "o/b");
      yield* repo(2, 103, "o/c");
      const named = (installationId: number, names: ReadonlyArray<string>) =>
        Effect.map(history.reposNamed(installationId, names), (rs) =>
          rs.map((r) => [r.repoId, r.name]).sort(),
        );
      expect(yield* named(1, ["o/a", "o/b", "o/c", "O/A", "o/a"])).toEqual([
        [A, "o/a"],
        [B, "o/b"],
      ]);
      expect(yield* named(2, ["o/a", "o/c"])).toEqual([[103, "o/c"]]);
      expect(yield* named(1, [])).toEqual([]);
      // More names than one bound list holds go in runs, as one batch.
      const many = Array.from({ length: 40_000 }, (_, i) => `owner-${i}/a-repository-${i}`);
      expect(yield* named(1, [...many, "o/b"])).toEqual([[B, "o/b"]]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("reposCalledAreTheInstallationsLiveReposWhateverTheirCase", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "O/a");
      yield* repo(1, B, "o/b");
      yield* repo(2, 103, "o/c");
      const called = (installationId: number, names: ReadonlyArray<string>) =>
        Effect.map(history.reposCalled(installationId, names), (rs) =>
          rs.map((r) => [r.repoId, r.name]).sort(),
        );
      // Each under its stored name, once, however many spellings asked for it.
      expect(yield* called(1, ["o/a", "O/A", "o/A", "o/B", "o/c"])).toEqual([
        [A, "O/a"],
        [B, "o/b"],
      ]);
      expect(yield* called(2, ["O/C"])).toEqual([[103, "o/c"]]);
      expect(yield* called(1, [])).toEqual([]);
      // ASCII case only, as GitHub's names: another letter's case is another name.
      yield* repo(1, 104, "o/é");
      expect(yield* called(1, ["o/É"])).toEqual([]);
      expect(yield* called(1, ["O/é"])).toEqual([[104, "o/é"]]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("spendStatsSayWhichRunOfEachGroupCameFirst", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      yield* (yield* Projection).apply([
        event(A, 1, 1, "fix", "1 turns, $0.10, by m at low effort"),
        event(A, 2, 1, "fix", "1 turns, $0.10, by m at high effort"),
        event(A, 3, 1, "resolved", "a in 1 turns, $0.10, by m at low effort"),
        event(A, 4, 1, "fix", "1 turns, $0.10, by m at low effort"),
      ]);
      const rows = (yield* history.spendStats(1, everything, 30, T0)).rows;
      const ids = (yield* exec("SELECT id, seq FROM events ORDER BY seq")).map((r) => r.id);
      expect(rows.map((r) => [r.effort, r.task, r.first])).toEqual([
        [Option.some("high"), "fix", ids[1]],
        [Option.some("low"), "fix", ids[0]],
        [Option.some("low"), "rebase", ids[2]],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("developerStatsBindOnlyTheReposWithAnExitOfTheWindowAndRankEachGroupFromOneRead", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      yield* repo(1, B, "o/b");
      yield* (yield* Projection).apply([
        exit(A, 1, 1, "merged", { summary: by("ann"), enqueuedAt: T0 - 60_000 }),
        exit(B, 1, 2, "merged", { summary: by("bo"), enqueuedAt: T0 - 120_000, at: T0 - 40 * DAY }),
      ]);
      // A user who reads a thousand repos, two of them these.
      const within = [A, B, ...Array.from({ length: 1000 }, (_, i) => 5000 + i)];
      const slice: Slice = { ...everything, within: Option.some(within) };
      const seen: Array<{ text: string; params: ReadonlyArray<unknown> }> = [];
      const got = yield* history.developerStats(1, slice, 30, T0).pipe(
        Effect.provideService(Statement.CurrentTransformer, (st) =>
          Effect.sync(() => {
            const [text, params] = st.compile();
            seen.push({ text: text.replace(/\s+/g, " "), params });
            return st;
          }),
        ),
      );
      expect(got.rows.map((r) => [r.author.login, r.p50Secs])).toEqual([["ann", Option.some(60)]]);
      const ranked = seen.filter((s) => s.text.includes("vals AS MATERIALIZED"));
      expect(ranked.length).toBe(1);
      for (const r of ranked) {
        // The table once, the values after.
        expect(r.text.match(/FROM exits/g)?.length).toBe(1);
        // Of the thousand, only the repo with an exit of the window is bound.
        expect(r.params.filter((p) => typeof p === "string" && p.startsWith("["))).toEqual([
          JSON.stringify([A]),
        ]);
      }
    }).pipe(Effect.provide(Services)),
  );

  it.effect("percentilesReadTheirRanksFromTheBottom", () =>
    Effect.gen(function* () {
      const history = yield* History;
      yield* repo(1, A, "o/a");
      // 21 merged exits of 1 to 21 seconds: the median is the 11th, the 95th the 20th.
      yield* (yield* Projection).apply(
        Array.from({ length: 21 }, (_, i) =>
          exit(A, i + 1, i + 1, "merged", {
            summary: by("ann"),
            enqueuedAt: T0 - HOUR - (i + 1) * 1000,
            at: T0 - HOUR,
          }),
        ),
      );
      const all = (yield* history.exitStats(1, everything, 30, 0, T0)).rows.at(-1);
      expect([all?.p50Secs, all?.p95Secs]).toEqual([Option.some(11), Option.some(20)]);
      const dev = (yield* history.developerStats(1, everything, 30, T0)).rows[0];
      expect([dev?.p50Secs, dev?.p95Secs]).toEqual([Option.some(11), Option.some(20)]);
    }).pipe(Effect.provide(Services)),
  );
});
