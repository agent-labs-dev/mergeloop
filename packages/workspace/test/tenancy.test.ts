// The tenant boundary: every history row belongs to the installation it was written under,
// whatever later happens to its repository.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type ExitQuery, everything, History } from "../src/History.ts";
import { type LaneRow, Projection, type ReviewRow } from "../src/Projection.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { by, event, exit, name } from "./fixtures.ts";
import { HOUR, Services, T0 } from "./support.ts";

const A = 1;
const B = 2;
const R = 7;
const NOW = T0 + HOUR;

const query = (installationId: number): ExitQuery => ({
  installationId,
  slice: everything,
  outcomes: [],
  days: Option.none(),
  before: Option.none(),
  limit: 10,
  pr: Option.none(),
});

const lane = (installationId: number, version: number): LaneRow => ({
  _tag: "Lane",
  installationId,
  repoId: R,
  trunk: "main",
  lane: Option.some(Lane.emptyLane),
  version,
});

const review = (installationId: number, reviewId: number): ReviewRow => ({
  _tag: "Review",
  installationId,
  repoId: R,
  reviewId,
  number: 1,
  status: "approved",
  answered: true,
  waitedSecs: Option.some(5),
  findings: [],
  answers: {},
  createdAt: T0,
  version: 1,
});

/** What each `History` read shows the installation of the repo's history. */
const everythingOf = (installationId: number) =>
  Effect.gen(function* () {
    const h = yield* History;
    return {
      exits: (yield* h.exits(query(installationId), NOW)).map((e) => [
        e.pr,
        e.repo,
        e.summary.title,
      ]),
      lastExits: (yield* h.lastExits(installationId, R, [1, 2])).map((e) => e.pr),
      exitStats: (yield* h.exitStats(installationId, everything, 30, 0, NOW)).map((s) => s.merged),
      developers: (yield* h.developerStats(installationId, everything, 30, NOW)).map(
        (d) => d.author.login,
      ),
      steps: (yield* h.stepStats(installationId, everything, 30, NOW)).length,
      byDay: yield* h.mergedByDay(installationId, everything, 1, NOW),
      spends: (yield* h.spendStats(installationId, everything, 30, NOW)).length,
      lanes: (yield* h.lanes(installationId)).map((l) => [l.repo, l.version]),
      reviews: (yield* h.reviewsSince(installationId, 30, NOW)).length,
      reviewsOfPrs: (yield* h.reviewsOfPrsSince(installationId, 30, NOW)).length,
      reviewStats: (yield* h.reviewStats(installationId, everything, 30, NOW)).prs,
    };
  });

describe("tenancy", () => {
  it.effect("aTransferredRepoLeavesItsHistoryWithItsOldInstallation", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const p = yield* Projection;
      yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0);
      yield* p.apply([
        exit(R, 1, 1, "merged", {
          installationId: A,
          summary: { ...by("ann"), title: "A's secret" },
          enqueuedAt: T0 - 1000,
          steps: { waiting: 1 },
          at: T0,
        }),
        event(R, 2, 1, "fix", "2 turns", T0, A),
        lane(A, 1),
        review(A, 1),
      ]);
      const before = yield* everythingOf(A);

      // GitHub moved it to B, as `b/r`: B's rows are B's from now on.
      yield* w.setHasConfig(B, { repoId: R, name: name("b/r") }, true, T0 + 1);
      expect(yield* everythingOf(A)).toEqual({ ...before, lanes: [] });
      expect(before.exits).toEqual([[1, "a/r", "A's secret"]]);
      expect(yield* everythingOf(B)).toEqual({
        exits: [],
        lastExits: [],
        exitStats: [0],
        developers: [],
        steps: 0,
        byDay: [0],
        spends: 0,
        lanes: [],
        reviews: 0,
        reviewsOfPrs: 0,
        reviewStats: 0,
      });
      expect((yield* w.reposOf(A)).length).toBe(0);
      expect((yield* w.reposOf(B)).map((s) => s.repo.toString())).toEqual(["b/r"]);

      // B's own rows, under the same repo id and seq.
      yield* p.apply([exit(R, 1, 2, "ejected", { installationId: B, at: T0 + 2 }), lane(B, 1)]);
      expect((yield* everythingOf(B)).exits).toEqual([[2, "b/r", ""]]);
      expect((yield* everythingOf(B)).lanes).toEqual([["b/r", 1]]);
      expect((yield* everythingOf(A)).exits).toEqual([[1, "a/r", "A's secret"]]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aNameTakenOverKeepsTheOldRepoAsAFormerOne", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0);
      yield* (yield* Projection).apply([exit(R, 1, 1, "merged", { installationId: A })]);
      // A new repo now has the name.
      yield* w.setHasConfig(A, { repoId: 8, name: name("a/r") }, true, T0 + 1);
      const exits = yield* (yield* History).exits(query(A), NOW);
      expect(exits.map((e) => [e.repoId, e.repo])).toEqual([[R, "a/r"]]);
      expect((yield* w.reposOf(A)).map((s) => s.repoId)).toEqual([8]);
      expect(yield* w.repoId(A, name("a/r"))).toEqual(Option.some(8));
    }).pipe(Effect.provide(Services)),
  );

  it.effect("lastExitsReadsNoOtherInstallationsRepo", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0);
      yield* (yield* Projection).apply([exit(R, 1, 1, "merged", { installationId: A })]);
      const h = yield* History;
      expect(yield* h.lastExits(B, R, [1])).toEqual([]);
      expect((yield* h.lastExits(A, R, [1])).length).toBe(1);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRepoBackInItsOldInstallationHasItsOldSettings", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setEnabled(A, { repoId: R, name: name("a/r") }, Option.some(false), T0);
      yield* w.setHasConfig(B, { repoId: R, name: name("b/r") }, true, T0 + 1);
      yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0 + 2);
      expect(Option.map(yield* w.repoState(A, R), (s) => s.enabled)).toEqual(
        Option.some(Option.some(false)),
      );
      expect(yield* w.repoState(B, R)).toEqual(Option.none());
    }).pipe(Effect.provide(Services)),
  );
});
