// Every statistics window with a row exactly on its edge, and the review statistics in SQL held
// to the Rust's, ported as `reviewStats`, on random reviews.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { everything, History, type ReviewFact, reviewStats } from "../src/History.ts";
import { type FindingFact, Projection, type ReviewRow } from "../src/Projection.ts";
import { by, event, exit, INSTALLATION, repo } from "./fixtures.ts";
import { DAY, Services, T0 } from "./support.ts";

const A = 1;
const EDGE = T0 - 30 * DAY;

const review = (o: Partial<ReviewRow> & { reviewId: number }): ReviewRow => ({
  _tag: "Review",
  installationId: INSTALLATION,
  repoId: A,
  number: 1,
  status: "approved",
  answered: false,
  waitedSecs: Option.none(),
  findings: [],
  answers: {},
  createdAt: T0,
  version: 1,
  ...o,
});

describe("windows", () => {
  it.effect("aRowOnAWindowsEdgeIsOutAndOneJustInsideIsIn", () =>
    Effect.gen(function* () {
      const h = yield* History;
      yield* repo(1, A, "o/a");
      const merged = (seq: number, at: number) =>
        exit(A, seq, seq, "merged", {
          summary: by("ann"),
          enqueuedAt: at - 1000,
          steps: { waiting: 1 },
          at,
        });
      yield* (yield* Projection).apply([
        merged(1, EDGE),
        merged(2, EDGE + 1),
        event(A, 3, 1, "fix", "1 turns", EDGE),
        event(A, 4, 2, "fix", "2 turns", EDGE + 1),
      ]);
      // `at > now - days`: the edge is out.
      expect(
        (yield* Effect.map(h.exitStats(1, everything, 30, 0, T0), (g) => g.rows)).at(-1)?.merged,
      ).toBe(1);
      expect(
        (yield* Effect.map(h.developerStats(1, everything, 30, T0), (g) => g.rows)).map(
          (d) => d.merged,
        ),
      ).toEqual([1]);
      expect((yield* h.stepStats(1, everything, 30, T0)).length).toBe(1);
      expect(
        (yield* Effect.map(h.spendStats(1, everything, 30, T0), (g) => g.rows)).map((s) => s.turns),
      ).toEqual([2]);
      // `at <= now - toDays`: that edge is in, a millisecond past it out.
      expect(
        (yield* Effect.map(h.exitStats(1, everything, 31, 30, T0), (g) => g.rows)).at(-1)?.merged,
      ).toBe(1);
      expect(
        (yield* Effect.map(h.exitStats(1, everything, 31, 30, T0 - 1), (g) => g.rows)).at(-1)
          ?.merged,
      ).toBe(0);
      expect((yield* h.stepStats(1, everything, 30, T0 + 1)).length).toBe(0);
      expect(
        (yield* Effect.map(h.developerStats(1, everything, 30, T0 + 1), (g) => g.rows)).length,
      ).toBe(0);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("mergedByDayCountsBothEndsOfItsRange", () =>
    Effect.gen(function* () {
      const h = yield* History;
      yield* repo(1, A, "o/a");
      const today = Math.floor(T0 / DAY) * DAY;
      const from = today - 2 * DAY;
      yield* (yield* Projection).apply([
        exit(A, 1, 1, "merged", { at: from - 1 }),
        exit(A, 2, 2, "merged", { at: from }),
        exit(A, 3, 3, "merged", { at: today + DAY - 1 }),
        exit(A, 4, 4, "merged", { at: today + DAY }),
      ]);
      expect(yield* h.mergedByDay(1, everything, 3, T0)).toEqual([1, 0, 1]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("reviewsOnTheEdgeOfTheWindow", () =>
    Effect.gen(function* () {
      const h = yield* History;
      yield* repo(1, A, "o/a");
      yield* (yield* Projection).apply([
        // PR 1 first reviewed exactly on the edge: out, with its later review.
        review({ reviewId: 1, number: 1, createdAt: EDGE }),
        review({ reviewId: 2, number: 1, createdAt: EDGE + 5 }),
        // PR 2 first reviewed just inside.
        review({ reviewId: 3, number: 2, createdAt: EDGE + 1 }),
      ]);
      expect(
        (yield* Effect.map(h.reviewsSince(1, 30, T0, 1000, Option.none()), (p) => p.rows)).map(
          (r) => r.reviewId,
        ),
      ).toEqual([2, 3]);
      expect(
        (yield* Effect.map(h.reviewsOfPrsSince(1, 30, T0, 1000, Option.none()), (p) => p.rows)).map(
          (r) => r.reviewId,
        ),
      ).toEqual([3]);
      expect((yield* h.reviewStats(1, everything, 30, T0)).prs).toBe(1);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("reviewStatsFiltersItsReposInSql", () =>
    Effect.gen(function* () {
      const h = yield* History;
      yield* repo(1, A, "o/a");
      yield* repo(1, 2, "o/b");
      yield* (yield* Projection).apply([
        review({ reviewId: 1, number: 1 }),
        review({ reviewId: 1, repoId: 2, number: 1, status: "changes" }),
      ]);
      const of = (slice: typeof everything) =>
        Effect.map(h.reviewStats(1, slice, 30, T0 + 1), (s) => [s.prs, s.rounds.passed]);
      expect(yield* of(everything)).toEqual([2, 1]);
      expect(yield* of({ ...everything, repoId: Option.some(2) })).toEqual([1, 0]);
      expect(yield* of({ ...everything, within: Option.some([A]) })).toEqual([1, 1]);
    }).pipe(Effect.provide(Services)),
  );
});

describe("reviewStats in SQL", () => {
  it.effect("matchesTheRustsOnRandomReviews", () =>
    Effect.gen(function* () {
      const h = yield* History;
      yield* repo(1, A, "o/a");
      yield* repo(1, 2, "o/b");
      let seed = 7;
      const rand = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return seed % n;
      };
      const statuses = [
        "pending",
        "running",
        "asks",
        "failed",
        "approved",
        "changes",
        "stale",
      ] as const;
      const outcomes = [null, "fixed", "wrong", "intended", "dismissed"] as const;
      const leans = ["fine", "change", "pre_existing"] as const;
      const rows: Array<ReviewRow> = [];
      for (let i = 1; i <= 400; i++) {
        const findings: Array<FindingFact> = Array.from({ length: rand(4) }, (_, j) => ({
          id: `f${j}`,
          kind: "other",
          confidence: 80,
          lean: leans[rand(3)] ?? "fine",
          asked: rand(2) === 0,
          sentBack: rand(2) === 0,
          withdrawn: rand(4) === 0,
          outcome: outcomes[rand(5)] ?? null,
        }));
        rows.push(
          review({
            reviewId: i,
            repoId: rand(2) === 0 ? A : 2,
            number: 1 + rand(150),
            status: statuses[rand(7)] ?? "pending",
            answered: rand(3) === 0,
            waitedSecs: rand(2) === 0 ? Option.some(rand(1000)) : Option.none(),
            findings,
            createdAt: T0 - rand(34) * DAY - rand(1000),
          }),
        );
      }
      yield* (yield* Projection).apply(rows);
      const facts: ReadonlyArray<ReviewFact> = yield* Effect.map(
        h.reviewsOfPrsSince(1, 30, T0 + 1, 1000, Option.none()),
        (p) => p.rows,
      );
      expect(facts.length).toBeGreaterThan(50);
      expect(yield* h.reviewStats(1, everything, 30, T0 + 1)).toEqual(reviewStats(facts, 30));
    }).pipe(Effect.provide(Services)),
  );
});
