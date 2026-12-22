import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "../src/Batch.ts";
import { everything, History, type ReviewFact, reviewStats } from "../src/History.ts";
import { CUT_MARKER, MAX_VALUE_BYTES } from "../src/internal.ts";
import {
  BATCH_STATEMENTS,
  type FindingFact,
  type LaneRow,
  Projection,
  type ReviewRow,
  TEXT_CAP,
} from "../src/Projection.ts";
import { event, exit, INSTALLATION, repo, summary } from "./fixtures.ts";
import { DAY, exec, Services, seen, T0 } from "./support.ts";

const candidate = (number: number, title = ""): Lane.Candidate => ({
  number,
  priority: false,
  hold: Option.none(),
  summary: summary({ title }),
  layers: [],
  pin: Option.none(),
  labeled: [],
});

const laneOf = (n: number, title = "") =>
  Lane.sync(
    Lane.emptyLane,
    Array.from({ length: n }, (_, i) => candidate(i + 1, title)),
  )[0];

const laneRow = (version: number, lane = Option.some(Lane.emptyLane), trunk = "main"): LaneRow => ({
  _tag: "Lane",
  at: T0,
  installationId: INSTALLATION,
  repoId: 1,
  trunk,
  lane,
  version,
});

const change = (id: string, sentBack: boolean, outcome: FindingFact["outcome"]): FindingFact => ({
  id,
  kind: "other",
  confidence: 90,
  lean: "change",
  asked: !sentBack,
  sentBack,
  withdrawn: false,
  outcome,
});

const review = (
  reviewId: number,
  number: number,
  status: ReviewRow["status"],
  o: Partial<ReviewRow> = {},
): ReviewRow => ({
  _tag: "Review",
  installationId: INSTALLATION,
  repoId: 1,
  reviewId,
  number,
  status,
  answered: false,
  waitedSecs: Option.none(),
  findings: [],
  answers: {},
  createdAt: T0,
  version: 1,
  ...o,
});

/** An entry of `lane` as the projection binds it. */
const entryJson = (lane: Lane.Lane) =>
  JSON.stringify([
    0,
    (Schema.encodeSync(Lane.Lane)(lane) as { entries: Array<unknown> }).entries[0],
  ]);

const count = (table: string) =>
  Effect.map(exec(`SELECT count(*) AS n FROM ${table}`), (rows) => rows[0]?.n);

describe("Projection", () => {
  it.effect("anEqualVersionChangesNothingEvenAcrossChunksOrUnderATombstone", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      const history = yield* History;
      yield* repo(1, 1, "o/a");
      const read = Effect.map(history.lanes(1, 5, Option.none()), (l) =>
        l.rows.map((x) => [x.version, x.lane.entries.map((e) => e.number)]),
      );
      // Entries of about 500 KB each: three chunks a lane.
      const big = (n: number, offset: number) =>
        Lane.sync(
          Lane.emptyLane,
          Array.from({ length: n }, (_, i) => candidate(offset + i, "t".repeat(500_000))),
        )[0];
      yield* p.apply([laneRow(3, Option.some(big(3, 1)))]);
      yield* p.apply([laneRow(3, Option.some(big(5, 100)))]);
      expect(yield* read).toEqual([[3, [1, 2, 3]]]);
      expect(yield* count("lane_entries")).toBe(3);
      // A tombstone at 4, then a write at 4: still deleted, and no entry under it.
      yield* p.apply([laneRow(4, Option.none())]);
      yield* p.apply([laneRow(4, Option.some(big(2, 200)))]);
      expect(yield* read).toEqual([]);
      expect(yield* count("lane_entries")).toBe(0);
      yield* p.apply([laneRow(5, Option.some(laneOf(2)))]);
      expect(yield* read).toEqual([[5, [1, 2]]]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("anExitsStepsAreThoseOfTheExitAsStored", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      const history = yield* History;
      yield* repo(1, 1, "o/a");
      yield* p.apply([exit(1, 1, 1, "ejected", { steps: { waiting: 1 } })]);
      // Replayed as merged, and with another step: the stored exit stays ejected, so no steps.
      yield* p.apply([exit(1, 1, 1, "merged", { steps: { waiting: 1, checks: 9 } })]);
      expect(yield* count("exit_steps")).toBe(0);
      expect(yield* history.stepStats(1, everything, 30, T0 + 1)).toEqual([]);
      // A merged one stored with one step: a replay with two keeps one.
      yield* p.apply([exit(1, 2, 2, "merged", { steps: { waiting: 1 } })]);
      yield* p.apply([exit(1, 2, 2, "merged", { steps: { waiting: 1, checks: 9 } })]);
      expect(yield* count("exit_steps")).toBe(1);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("lanesTooLargeForOneBatchTogetherGoInTwo", () =>
    Effect.gen(function* () {
      const real = yield* Batch;
      const batches: Array<number> = [];
      const counting = Layer.succeed(
        Batch,
        Batch.of({
          run: (statements) => {
            batches.push(statements.length);
            return real.run(statements);
          },
        }),
      );
      yield* repo(1, 1, "o/a");
      // Two lanes of about 5 MB, 12 statements each: few statements, past `BATCH_BYTES` together.
      const big = (trunk: string) =>
        laneRow(1, Option.some(laneOf(10, "t".repeat(500_000))), trunk);
      const r = yield* Effect.provide(
        Effect.gen(function* () {
          return yield* (yield* Projection).apply([big("a"), big("b")]);
        }),
        Layer.fresh(Projection.layer).pipe(Layer.provide(counting)),
      );
      expect(r).toEqual({ applied: 2, refused: [] });
      expect(batches).toEqual([13, 13]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aLargeApplyGoesInSeveralBatchesEachLaneWhole", () =>
    Effect.gen(function* () {
      const real = yield* Batch;
      const batches: Array<ReadonlyArray<string>> = [];
      const counting = Layer.succeed(
        Batch,
        Batch.of({
          run: (statements) => {
            batches.push(statements.map((st) => JSON.stringify(st.compile()[1]).slice(0, 2000)));
            return real.run(statements);
          },
        }),
      );
      yield* repo(1, 1, "o/a");
      // 300 lanes of 3 statements, and a lane of about 9 MB: 18 entries of a chunk each.
      const rows: Array<LaneRow> = [
        ...Array.from({ length: 300 }, (_, i) => laneRow(1, Option.some(laneOf(1)), `t${i}`)),
        laneRow(1, Option.some(laneOf(18, "t".repeat(500_000))), "huge"),
      ];
      const r = yield* Effect.provide(
        Effect.gen(function* () {
          return yield* (yield* Projection).apply(rows);
        }),
        Layer.fresh(Projection.layer).pipe(Layer.provide(counting)),
      );
      expect(r).toEqual({ applied: 301, refused: [] });
      expect(batches.length).toBeGreaterThan(1);
      for (const b of batches) expect(b.length).toBeLessThanOrEqual(BATCH_STATEMENTS);
      // The huge lane's header and every entry chunk, all binding its trunk, are in one batch.
      const withHuge = batches.filter((b) => b.some((params) => params.includes('"huge"')));
      expect(withHuge.length).toBe(1);
      expect(withHuge[0]?.filter((params) => params.includes('"huge"')).length).toBe(2 + 18);
      expect(yield* count("lane_entries")).toBe(318);
      expect((yield* (yield* History).lanes(1, 5, Option.none())).next._tag).toBe("Some");
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aReplayedWriteChangesNothing", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      yield* repo(1, 1, "o/a");
      yield* p.apply([
        event(1, 1, 7, "fix", "2 turns"),
        exit(1, 2, 7, "merged", { enqueuedAt: T0 - 1000, steps: { waiting: 1 }, at: T0 }),
      ]);
      // Replayed after a crash, with what changed since: the first write stands.
      const again = yield* p.apply([
        event(1, 1, 7, "fixing", "changed"),
        exit(1, 2, 7, "merged", { enqueuedAt: T0 - 5000, steps: { waiting: 9 }, at: T0 + 5 }),
      ]);
      expect(again).toEqual({ applied: 2, refused: [] });
      expect([yield* count("events"), yield* count("exits"), yield* count("exit_steps")]).toEqual([
        1, 1, 1,
      ]);
      const [x] = yield* exec("SELECT outcome, duration_secs, author_login, at FROM exits");
      expect({ ...x }).toEqual({ outcome: "merged", duration_secs: 1, author_login: null, at: T0 });
      // Its steps too: a merged exit replayed with other times keeps the first.
      const [e] = yield* exec("SELECT kind, message FROM events");
      expect({ ...e }).toEqual({ kind: "fix", message: "2 turns" });
      const [st] = yield* exec("SELECT secs, at FROM exit_steps");
      expect({ ...st }).toEqual({ secs: 1, at: T0 });
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aLaneOrReviewLandsOnlyWithAHigherVersion", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      const history = yield* History;
      yield* repo(1, 1, "o/a");
      const held = (n: number) => Option.some({ ...Lane.emptyLane, batchPr: Option.some(n) });
      yield* p.apply([laneRow(2, held(5))]);
      // Older, or the same version again: ignored. Within one batch, in order.
      yield* p.apply([laneRow(1, held(1)), laneRow(2, held(2))]);
      const pr = Effect.map(
        Effect.map(history.lanes(1, 5, Option.none()), (p) => p.rows),
        (ls) => ls.map((l) => [l.version, l.lane.batchPr]),
      );
      expect(yield* pr).toEqual([[2, Option.some(5)]]);
      yield* p.apply([laneRow(3, held(3)), laneRow(4, held(9)), laneRow(3, held(3))]);
      expect(yield* pr).toEqual([[4, Option.some(9)]]);
      // Deleted: a tombstone with its own version, so a late save cannot bring it back.
      yield* p.apply([laneRow(5, Option.none())]);
      yield* p.apply([laneRow(4, held(4))]);
      expect(yield* Effect.map(history.lanes(1, 5, Option.none()), (p) => p.rows)).toEqual([]);
      // A save after the delete, with a higher version, is the lane again.
      yield* p.apply([laneRow(6, held(6))]);
      expect(yield* pr).toEqual([[6, Option.some(6)]]);

      const status = Effect.map(
        Effect.map(history.reviewsSince(1, 30, T0 + 1, 1000, Option.none()), (p) => p.rows),
        (rs) => rs.map((r) => r.status),
      );
      yield* p.apply([review(1, 7, "running", { version: 2 })]);
      yield* p.apply([review(1, 7, "pending", { version: 1 })]);
      expect(yield* status).toEqual(["running"]);
      // The same version again does not land either.
      yield* p.apply([review(1, 7, "stale", { version: 2 })]);
      expect(yield* status).toEqual(["running"]);
      yield* p.apply([review(1, 7, "approved", { version: 3 })]);
      expect(yield* status).toEqual(["approved"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aLaneOfFiveThousandEntriesRoundTrips", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      const history = yield* History;
      yield* repo(1, 1, "o/a");
      // Each entry's summary about 1 KB: some 5 MB, past one D1 row, within a Durable Object's.
      const big = laneOf(5_000, "t".repeat(1_000));
      yield* p.apply([laneRow(1, Option.some(big))]);
      const [read] = yield* Effect.map(history.lanes(1, 5, Option.none()), (p) => p.rows);
      expect(read?.lane.entries.length).toBe(5_000);
      expect(read?.lane).toEqual(big);
      // Replaced whole under a higher version, and shorter.
      const small = laneOf(3);
      yield* p.apply([laneRow(2, Option.some(small))]);
      expect(
        (yield* Effect.map(history.lanes(1, 5, Option.none()), (p) => p.rows))[0]?.lane,
      ).toEqual(small);
      expect(yield* count("lane_entries")).toBe(3);
      // A lower version leaves it as it is, entries and all.
      yield* p.apply([laneRow(1, Option.some(big))]);
      expect(yield* count("lane_entries")).toBe(3);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRowAtTheLimitIsRefusedCleanlyAndOneJustUnderIsBoundWithinIt", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      yield* repo(1, 1, "o/a");
      // The entry as `[position, entry]`: its JSON, with the brackets of the list it is bound in,
      // exactly at the value limit. Refused as a row, never bound past the limit.
      const base = entryJson(laneOf(1)).length;
      const room = MAX_VALUE_BYTES - 2 - base;
      const at = yield* p.apply([laneRow(1, Option.some(laneOf(1, "x".repeat(room))))]);
      expect(at.refused.map((x) => x.index)).toEqual([0]);
      expect(at.refused[0]?.reason).toContain("limit");
      // Its record's overhead under: written, and bound within the limit (support's check).
      const under = laneOf(1, "x".repeat(room - 200));
      expect(yield* p.apply([laneRow(2, Option.some(under))])).toEqual({ applied: 1, refused: [] });
      expect((yield* (yield* History).lanes(1, 5, Option.none())).rows[0]?.lane).toEqual(under);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aLargeEntryIsStoredAsItsBytesNotEncodedTwice", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      yield* repo(1, 1, "o/a");
      // Control characters: JSON writes each as 6 bytes; encoded twice, 36. 1.81 MB once.
      const lane = laneOf(1, "\u0001".repeat(300_000));
      expect((yield* p.apply([laneRow(1, Option.some(lane))])).refused).toEqual([]);
      const [row] = yield* exec("SELECT length(CAST(entry AS BLOB)) AS n FROM lane_entries");
      expect(row?.n).toBeLessThan(1_900_000);
      expect((yield* (yield* History).lanes(1, 5, Option.none())).rows[0]?.lane).toEqual(lane);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("oneBadRowIsRefusedAndTheOthersWritten", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      yield* repo(1, 1, "o/a");
      const huge = summary({ title: "x".repeat(MAX_VALUE_BYTES) });
      const r = yield* p.apply([
        event(1, 1, 7, "fix", "ok"),
        exit(1, 2, 7, "merged", { summary: huge }),
        exit(1, 3, 7, "merged", { steps: { waiting: Number.NaN } }),
        review(1, 7, "bogus" as ReviewRow["status"]),
        exit(1, 4, 7, "merged", { steps: { dancing: 1 } as never }),
        { ...event(1, 5, 7, "fix", "x"), seq: -1 },
        exit(1, 6, 8, "merged"),
      ]);
      expect(r.applied).toBe(2);
      expect(r.refused.map((x) => x.index)).toEqual([1, 2, 3, 4, 5]);
      expect(r.refused[0]?.reason).toContain("limit");
      expect(r.refused[1]?.reason).toContain("NaN");
      expect(r.refused[2]?.reason).toContain("bogus");
      expect(r.refused[3]?.reason).toContain("dancing");
      expect(r.refused[4]?.reason).toContain("integer");
      expect([yield* count("events"), yield* count("exits")]).toEqual([1, 1]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("freeTextIsCutToItsCapWithAMarker", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      yield* repo(1, 1, "o/a");
      const long = "é".repeat(TEXT_CAP);
      yield* p.apply([event(1, 1, 7, "fix", long), exit(1, 2, 7, "ejected", { detail: long })]);
      const [e] = yield* exec("SELECT message, length(CAST(message AS BLOB)) AS n FROM events");
      const [x] = yield* exec("SELECT detail, length(CAST(detail AS BLOB)) AS n FROM exits");
      for (const r of [e, x]) {
        expect(r?.n as number).toBeLessThanOrEqual(TEXT_CAP);
        expect(String(Object.values(r ?? {})[0]).endsWith(CUT_MARKER)).toBe(true);
      }
      // Short text is as it was.
      yield* p.apply([event(1, 3, 7, "fix", "2 turns")]);
      expect((yield* exec("SELECT message FROM events WHERE seq = 3"))[0]?.message).toBe("2 turns");
    }).pipe(Effect.provide(Services)),
  );

  it.effect(
    "aBatchOfThousandsStaysWithinEveryLimit",
    () =>
      Effect.gen(function* () {
        const p = yield* Projection;
        yield* repo(1, 1, "o/a");
        const before = seen.statements;
        const big = "x".repeat(2_000);
        const rows = Array.from({ length: 3_000 }, (_, i) =>
          exit(1, i + 1, i + 1, "merged", {
            summary: summary({ title: big }),
            enqueuedAt: T0 - 1000,
            steps: { waiting: 1, checks: 2 },
            at: T0,
          }),
        );
        yield* p.apply(rows);
        expect(yield* count("exits")).toBe(3_000);
        expect(yield* count("exit_steps")).toBe(6_000);
        expect(seen.statements - before).toBeLessThan(20);
      }).pipe(Effect.provide(Services)),
    // Some 6 MB through the batch's lists: 0.2 s on a laptop, 0.9 to 5.5 s on CI's shared runners
    // beside the package's other files, past the default 5 s there at its slowest.
    20_000,
  );

  it.effect("aBatchTheDatabaseRefusesWritesNothing", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      const sql = yield* SqlClient.SqlClient;
      const refused = yield* Effect.flip(
        (yield* Batch).run([
          sql`INSERT INTO lane_views (installation_id, repo_id, trunk, header, version)
            VALUES (1, 1, 'main', NULL, 1)`,
          sql`INSERT INTO events (installation_id, repo_id, seq, pr, at, kind, message)
            VALUES (1, 1, 1, 'x', 0, 'k', 'm')`,
        ]),
      );
      expect(refused._tag).toBe("SqlError");
      expect(yield* count("lane_views")).toBe(0);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("reviewsOfPrsFirstReviewedInTheWindowCarryTheirWholeHistory", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      const history = yield* History;
      yield* repo(1, 1, "o/a");
      yield* p.apply([
        review(1, 7, "changes", { createdAt: T0 - 40 * DAY }),
        review(2, 7, "approved", { createdAt: T0 - DAY }),
        review(3, 8, "changes", {
          createdAt: T0 - 2 * DAY,
          findings: [change("f1", true, "fixed")],
        }),
        review(4, 8, "approved", { createdAt: T0 - DAY }),
      ]);
      expect(
        (yield* Effect.map(
          history.reviewsSince(1, 30, T0, 1000, Option.none()),
          (p) => p.rows,
        )).map((r) => r.reviewId),
      ).toEqual([4, 2, 3]);
      expect(
        (yield* Effect.map(
          history.reviewsOfPrsSince(1, 30, T0, 1000, Option.none()),
          (p) => p.rows,
        )).map((r) => r.reviewId),
      ).toEqual([4, 3]);
      const stats = yield* history.reviewStats(
        1,
        { repoId: Option.none(), within: Option.none(), author: Option.none() },
        30,
        T0,
      );
      expect([stats.prs, stats.rounds.passed, stats.changes.fixed]).toEqual([1, 1, 1]);
    }).pipe(Effect.provide(Services)),
  );
});

const fact = (
  reviewId: number,
  number: number,
  status: ReviewFact["status"],
  findings: ReadonlyArray<FindingFact> = [],
): ReviewFact => ({
  repoId: 1,
  reviewId,
  number,
  status,
  answered: false,
  waitedSecs: Option.none(),
  findings,
  answers: {},
  createdAt: "",
});

// Ported from the tests of `crates/web/src/review_stats.rs`.
describe("reviewStats", () => {
  it("eachChangeCountsByWhatBecameOfIt", () => {
    const fine: FindingFact = { ...change("f9", false, null), lean: "fine" };
    const withdrawn: FindingFact = {
      ...change("f4", true, "intended"),
      sentBack: false,
      withdrawn: true,
      asked: false,
    };
    const cleared: FindingFact = { ...change("f6", true, null), sentBack: false, asked: false };
    const s = reviewStats(
      [
        fact(1, 7, "changes", [
          change("f1", true, "fixed"),
          change("f2", true, "wrong"),
          change("f3", false, "dismissed"),
          withdrawn,
          change("f5", true, null),
          cleared,
          fine,
        ]),
        fact(2, 7, "approved", [change("f1", true, "fixed")]),
      ],
      30,
    );
    expect(s.changes).toEqual({ fixed: 2, wrong: 1, intended: 1, dismissed: 1, open: 1 });
  });

  it("aPrPassesOnItsFirstApprovalCountingOnlyFinishedReviews", () => {
    const s = reviewStats(
      [
        fact(1, 1, "approved"),
        fact(3, 2, "approved"),
        fact(2, 2, "changes"),
        fact(9, 2, "changes"),
        fact(10, 3, "changes"),
        fact(11, 3, "stale"),
        fact(12, 3, "asks"),
        fact(13, 3, "changes"),
        fact(14, 3, "changes"),
        fact(15, 3, "approved"),
        fact(20, 4, "changes"),
        fact(21, 4, "pending"),
      ],
      30,
    );
    expect(s.prs).toBe(4);
    expect(s.rounds).toEqual({
      passed: 3,
      firstReview: 1,
      oneRound: 2,
      fivePlus: 1,
      meanReviews: Option.some(8 / 3),
      notPassed: 1,
    });
  });

  it("aReviewAfterThePrPassedCountsForNothing", () => {
    const asked: ReviewFact = {
      ...fact(2, 1, "approved", [change("f2", false, "dismissed")]),
      answered: true,
    };
    // A rebase carries the approval to a new head, findings and all.
    const carried: ReviewFact = { ...asked, reviewId: 3 };
    const s = reviewStats(
      [fact(1, 1, "changes", [change("f1", true, "fixed")]), asked, carried],
      30,
    );
    expect(s.changes).toEqual({ fixed: 1, wrong: 0, intended: 0, dismissed: 1, open: 0 });
    expect([s.humans.askedPrs, s.humans.answered]).toEqual([1, 1]);
  });

  it("aPrInAnotherRepoIsAnotherPr", () => {
    const s = reviewStats([fact(1, 1, "approved"), { ...fact(2, 1, "approved"), repoId: 2 }], 30);
    expect([s.prs, s.rounds.firstReview]).toEqual([2, 2]);
  });

  it("peopleAreCountedByThePrsTheyWereAskedAboutAndHowLongTheyTook", () => {
    const answered = (id: number, number: number, secs: number): ReviewFact => ({
      ...fact(id, number, "approved"),
      answered: true,
      waitedSecs: Option.some(secs),
    });
    const s = reviewStats(
      [
        answered(1, 1, 60),
        fact(2, 2, "asks"),
        answered(3, 2, 600),
        answered(4, 3, 120),
        fact(5, 4, "approved"),
      ],
      30,
    );
    expect(s.humans).toEqual({ askedPrs: 3, answered: 3, waitP50Secs: Option.some(120) });
    const none = reviewStats([fact(1, 1, "approved")], 30);
    expect(none.humans).toEqual({ askedPrs: 0, answered: 0, waitP50Secs: Option.none() });
    expect(none.rounds.meanReviews).toEqual(Option.some(1));
    expect(reviewStats([], 30).rounds.meanReviews).toEqual(Option.none());
  });
});
