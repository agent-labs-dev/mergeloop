import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "../src/Batch.ts";
import { History, type ReviewFact, reviewStats } from "../src/History.ts";
import { MAX_VALUE_BYTES } from "../src/internal.ts";
import { type FindingFact, Projection, type ReviewRow } from "../src/Projection.ts";
import { event, exit, repo, summary } from "./fixtures.ts";
import { DAY, exec, Services, seen, T0 } from "./support.ts";

const lane = (version: number, trunk = "main"): ReviewRow | ReturnType<typeof laneRow> =>
  laneRow(version, trunk);
const laneRow = (version: number, trunk: string, held = Option.none<number>()) => ({
  _tag: "Lane" as const,
  repoId: 1,
  trunk,
  lane: Option.some({ ...Lane.emptyLane, batchPr: held }),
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

const count = (table: string) =>
  Effect.map(exec(`SELECT count(*) AS n FROM ${table}`), (rows) => rows[0]?.n);

describe("Projection", () => {
  it.effect("aReplayedWriteChangesNothing", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      yield* repo(1, 1, "o/a");
      const rows = [
        event(1, 1, 7, "fix", "2 turns"),
        exit(1, 2, 7, "merged", { enqueuedAt: T0 - 1000, steps: { waiting: 1 }, at: T0 }),
      ];
      yield* p.apply(rows);
      // Replayed after a crash, with what changed since: the first write stands.
      yield* p.apply([event(1, 1, 7, "fix", "changed"), exit(1, 2, 7, "ejected", { at: T0 + 5 })]);
      yield* p.apply(rows);
      expect([yield* count("events"), yield* count("exits"), yield* count("exit_steps")]).toEqual([
        1, 1, 1,
      ]);
      const [x] = yield* exec("SELECT outcome, duration_secs, author_login FROM exits");
      expect({ ...x }).toEqual({ outcome: "merged", duration_secs: 1, author_login: null });
      const [e] = yield* exec("SELECT message FROM events");
      expect(e?.message).toBe("2 turns");
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aLaneOrReviewLandsOnlyWithAHigherVersion", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      const history = yield* History;
      yield* repo(1, 1, "o/a");
      yield* p.apply([laneRow(2, "main", Option.some(5))]);
      // Older, or the same again: ignored. Within one batch, in order.
      yield* p.apply([laneRow(1, "main"), laneRow(2, "main")]);
      const held = (yield* history.lanes(1)).map((l) => [l.trunk, l.version, l.lane.batchPr]);
      expect(held).toEqual([["main", 2, Option.some(5)]]);
      yield* p.apply([laneRow(3, "main"), laneRow(4, "main", Option.some(9)), laneRow(3, "main")]);
      expect((yield* history.lanes(1)).map((l) => [l.version, l.lane.batchPr])).toEqual([
        [4, Option.some(9)],
      ]);
      // Deleted: a version too, so a late save cannot bring it back.
      yield* p.apply([{ _tag: "Lane", repoId: 1, trunk: "main", lane: Option.none(), version: 5 }]);
      yield* p.apply([lane(4)]);
      expect(yield* history.lanes(1)).toEqual([]);

      yield* p.apply([review(1, 7, "running", { version: 2 })]);
      yield* p.apply([review(1, 7, "pending", { version: 1 })]);
      expect((yield* history.reviewsSince(1, 30, T0 + 1)).map((r) => r.status)).toEqual([
        "running",
      ]);
      yield* p.apply([review(1, 7, "approved", { version: 3 })]);
      expect((yield* history.reviewsSince(1, 30, T0 + 1)).map((r) => r.status)).toEqual([
        "approved",
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aBatchOfThousandsStaysWithinEveryLimit", () =>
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
      // A few statements of one parameter each, every one within D1's limits (support's check).
      expect(seen.statements - before).toBeLessThan(20);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aFailedBatchWritesNothing", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      yield* repo(1, 1, "o/a");
      // The lane is fine; the exit's summary passes the value limit.
      const huge = summary({ title: "x".repeat(MAX_VALUE_BYTES) });
      const e = yield* Effect.flip(
        p.apply([laneRow(1, "main"), exit(1, 1, 1, "merged", { summary: huge })]),
      );
      expect([e._tag, e.table]).toEqual(["StoreError", "exits"]);
      expect([yield* count("lane_views"), yield* count("exits")]).toEqual([0, 0]);
      // And a statement the database refuses rolls back the batch's others.
      const sql = yield* SqlClient.SqlClient;
      const refused = yield* Effect.flip(
        (yield* Batch).run([
          sql`INSERT INTO lane_views (repo_id, trunk, lane, version) VALUES (1, 'main', NULL, 1)`,
          sql`INSERT INTO events (repo_id, seq, pr, at, kind, message) VALUES (1, 1, 'x', 0, 'k', 'm')`,
        ]),
      );
      expect(refused._tag).toBe("SqlError");
      expect(yield* count("lane_views")).toBe(0);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("projectionsWithoutARepoRowAreKeptButNotRead", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      const history = yield* History;
      yield* p.apply([exit(5, 1, 1, "merged")]);
      expect(yield* history.lastExits(5, [1])).toEqual([]);
      // Once the repo is known, they are.
      yield* repo(1, 5, "o/late");
      expect((yield* history.lastExits(5, [1])).map((e) => e.repo)).toEqual(["o/late"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("reviewsOfPrsFirstReviewedInTheWindowCarryTheirWholeHistory", () =>
    Effect.gen(function* () {
      const p = yield* Projection;
      const history = yield* History;
      yield* repo(1, 1, "o/a");
      yield* p.apply([
        // PR 7 first reviewed 40 days ago: out, with its recent review.
        review(1, 7, "changes", { createdAt: T0 - 40 * DAY }),
        review(2, 7, "approved", { createdAt: T0 - DAY }),
        // PR 8 first reviewed in the window.
        review(3, 8, "changes", {
          createdAt: T0 - 2 * DAY,
          findings: [change("f1", true, "fixed")],
        }),
        review(4, 8, "approved", { createdAt: T0 - DAY }),
      ]);
      expect((yield* history.reviewsSince(1, 30, T0)).map((r) => r.reviewId)).toEqual([4, 2, 3]);
      expect((yield* history.reviewsOfPrsSince(1, 30, T0)).map((r) => r.reviewId)).toEqual([4, 3]);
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
