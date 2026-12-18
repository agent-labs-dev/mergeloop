// The tenant boundary: every history row belongs to the installation it was written under,
// whatever later happens to its repository.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type ExitQuery, everything, History } from "../src/History.ts";
import { type LaneRow, Projection, type ReviewRow } from "../src/Projection.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { by, exit, metered, name, run, spent } from "./fixtures.ts";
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
  at: T0,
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
      events: (yield* h.events(installationId, R, Option.none(), 10)).map((e) => e.kind),
      exitStats: (yield* Effect.map(
        h.exitStats(installationId, everything, 30, 0, NOW),
        (g) => g.rows,
      )).map((s) => s.merged),
      developers: (yield* Effect.map(
        h.developerStats(installationId, everything, 30, NOW),
        (g) => g.rows,
      )).map((d) => d.author.login),
      steps: (yield* h.stepStats(installationId, everything, 30, NOW)).length,
      byDay: yield* h.mergedByDay(installationId, everything, 1, NOW),
      spends: (yield* Effect.map(h.spendStats(installationId, everything, 30, NOW), (g) => g.rows))
        .length,
      lanes: (yield* Effect.map(h.lanes(installationId, 5, Option.none()), (p) => p.rows)).map(
        (l) => [l.repo, l.version],
      ),
      reviews: (yield* Effect.map(
        h.reviewsSince(installationId, 30, NOW, 1000, Option.none()),
        (p) => p.rows,
      )).length,
      reviewsOfPrs: (yield* Effect.map(
        h.reviewsOfPrsSince(installationId, 30, NOW, 1000, Option.none()),
        (p) => p.rows,
      )).length,
      reviewStats: (yield* h.reviewStats(installationId, everything, 30, NOW)).prs,
      named: (yield* h.reposCalled(installationId, ["a/r", "b/r"])).map((r) => r.name),
      calls: Option.getOrNull(yield* h.calls(installationId, "job-r")),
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
        spent(R, 2, 1, "fix", "2 turns", T0, A),
        run(R, "job-r", 1, {
          installationId: A,
          metered: metered({ amount: 0, refusals: 2, responses: 0 }),
        }),
        lane(A, 1),
        review(A, 1),
      ]);
      const before = yield* everythingOf(A);
      expect(before.calls).toEqual({ refusals: 2, responses: 0 });

      // GitHub moved it to B, as `b/r`: B's rows are B's from now on.
      yield* w.setHasConfig(B, { repoId: R, name: name("b/r") }, true, T0 + 1);
      // A's own history stays A's; the repo's name is B's now, so A names no live repo.
      expect(yield* everythingOf(A)).toEqual({ ...before, lanes: [], named: [] });
      expect(before.named).toEqual(["a/r"]);
      expect(before.exits).toEqual([[1, "a/r", "A's secret"]]);
      expect(yield* everythingOf(B)).toEqual({
        exits: [],
        lastExits: [],
        events: [],
        exitStats: [0],
        developers: [],
        steps: 0,
        byDay: [0],
        spends: 0,
        lanes: [],
        reviews: 0,
        reviewsOfPrs: 0,
        reviewStats: 0,
        named: ["b/r"],
        calls: null,
      });
      expect((yield* Effect.map(w.reposOf(A, 1000, Option.none()), (p) => p.rows)).length).toBe(0);
      expect(
        (yield* Effect.map(w.reposOf(B, 1000, Option.none()), (p) => p.rows)).map((s) =>
          s.repo.toString(),
        ),
      ).toEqual(["b/r"]);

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
      expect(
        (yield* Effect.map(w.reposOf(A, 1000, Option.none()), (p) => p.rows)).map((s) => s.repoId),
      ).toEqual([8]);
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

  // The repo's object knows only its id: the installation and name it acts as are the live row's,
  // through a rename and a transfer.
  it.effect("aReposLiveRowByItsIdFollowsARenameAndATransfer", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      expect(yield* w.liveRepo(R)).toEqual(Option.none());
      yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0);
      expect(Option.map(yield* w.liveRepo(R), (s) => [s.installationId, `${s.repo}`])).toEqual(
        Option.some([A, "a/r"]),
      );
      yield* w.rename(A, { repoId: R, name: name("a/s") }, T0 + 1);
      expect(Option.map(yield* w.liveRepo(R), (s) => `${s.repo}`)).toEqual(Option.some("a/s"));
      yield* w.setHasConfig(B, { repoId: R, name: name("b/s") }, true, T0 + 2);
      expect(Option.map(yield* w.liveRepo(R), (s) => [s.installationId, `${s.repo}`])).toEqual(
        Option.some([B, "b/s"]),
      );
      yield* w.forget(B, R, T0 + 3);
      expect(yield* w.liveRepo(R)).toEqual(Option.none());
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

/** Both installations' rows on the same keys: repo 7, trunk `main`, PR 1, review 1, author `ann`. */
const sameKeys = (installationId: number, title: string, waited: number) => [
  exit(R, 1, 1, "merged", {
    installationId,
    summary: { ...by("ann", title), title },
    enqueuedAt: T0 - waited * 1000,
    steps: { waiting: waited },
    at: T0,
  }),
  exit(R, 2, 2, "ejected", { installationId, summary: by("ann", title), at: T0 + 1 }),
  spent(R, 3, 1, "fix", `${waited} turns, $0.50, by m-${title} at high effort`, T0, installationId),
  // The same job key in both: each reads its own calls.
  run(R, "job-r", 1, {
    installationId,
    metered: metered({ amount: 0, refusals: waited, responses: 0 }),
  }),
  {
    ...lane(installationId, 1),
    // Entries at the same positions, of other PRs: A's PR 10, B's PRs 20 and 21.
    lane: Option.some({
      ...Lane.sync(
        Lane.emptyLane,
        Array.from({ length: waited / 10 }, (_, i) => ({
          number: waited + i,
          priority: false,
          hold: Option.none(),
          summary: Lane.emptyPrSummary,
          layers: [],
          pin: Option.none(),
          labeled: [],
        })),
      )[0],
      batchPr: Option.some(waited),
    }),
  },
  {
    ...review(installationId, 1),
    status: "changes" as const,
    waitedSecs: Option.some(waited),
    findings: [
      {
        id: "f1",
        kind: "other",
        confidence: 80,
        lean: "change" as const,
        asked: true,
        sentBack: false,
        withdrawn: false,
        outcome: waited === 10 ? ("fixed" as const) : ("wrong" as const),
      },
    ],
  },
  { ...review(installationId, 2), waitedSecs: Option.some(waited) },
];

/** Everything every `History` method shows the installation, as plain values. */
const seenBy = (installationId: number) =>
  Effect.gen(function* () {
    const h = yield* History;
    const exits = yield* h.exits(query(installationId), NOW);
    const stats = yield* h.exitStats(installationId, everything, 30, 0, NOW);
    const devs = yield* h.developerStats(installationId, everything, 30, NOW);
    return {
      exits: exits.map((e) => [e.pr, e.repo, e.summary.title]),
      lastExits: (yield* h.lastExits(installationId, R, [1, 2])).map((e) => e.summary.title),
      stats: stats.rows.map((s) => [s.merged, s.ejected, Option.getOrNull(s.p50Secs)]),
      devs: devs.rows.map((d) => [d.author.avatarUrl, Option.getOrNull(d.p50Secs)]),
      steps: (yield* h.stepStats(installationId, everything, 30, NOW)).map((s) => s.p50Secs),
      byDay: yield* h.mergedByDay(installationId, everything, 1, NOW),
      spends: (yield* Effect.map(
        h.spendStats(installationId, everything, 30, NOW),
        (g) => g.rows,
      )).map((s) => [Option.getOrNull(s.model), s.turns]),
      lanes: (yield* h.lanes(installationId, 5, Option.none())).rows.map((l) => [
        Option.getOrNull(l.lane.batchPr),
        l.lane.entries.map((e) => e.number),
      ]),
      reviews: (yield* h.reviewsSince(installationId, 30, NOW, 100, Option.none())).rows.map(
        (r) => r.waitedSecs,
      ),
      reviewsOfPrs: (yield* h.reviewsOfPrsSince(
        installationId,
        30,
        NOW,
        100,
        Option.none(),
      )).rows.map((r) => r.findings.map((f) => f.outcome)),
      reviewStats: yield* h.reviewStats(installationId, everything, 30, NOW),
      calls: Option.getOrNull(yield* h.calls(installationId, "job-r")),
    };
  });

describe("two installations on the same keys", () => {
  it.effect("eachSeesOnlyItsOwnThroughEveryHistoryMethod", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      // Repo 7 was A's, then moved to B: both hold rows under its id.
      yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0);
      yield* (yield* Projection).apply(sameKeys(A, "A", 10));
      yield* w.setHasConfig(B, { repoId: R, name: name("b/r") }, true, T0 + 1);
      yield* (yield* Projection).apply(sameKeys(B, "B", 20));
      const a = yield* seenBy(A);
      const b = yield* seenBy(B);
      expect(a.exits).toEqual([
        [2, "a/r", ""],
        [1, "a/r", "A"],
      ]);
      expect(b.exits).toEqual([
        [2, "b/r", ""],
        [1, "b/r", "B"],
      ]);
      expect([a.lastExits, b.lastExits]).toEqual([
        ["A", ""],
        ["B", ""],
      ]);
      expect([a.stats, b.stats]).toEqual([
        [
          [1, 1, 10],
          [1, 1, 10],
        ],
        [
          [1, 1, 20],
          [1, 1, 20],
        ],
      ]);
      expect([a.devs, b.devs]).toEqual([[["A", 10]], [["B", 20]]]);
      expect([a.steps, b.steps]).toEqual([[10], [20]]);
      expect([a.byDay, b.byDay]).toEqual([[1], [1]]);
      expect([a.calls, b.calls]).toEqual([
        { refusals: 10, responses: 0 },
        { refusals: 20, responses: 0 },
      ]);
      expect([a.spends, b.spends]).toEqual([[["m-A", 10]], [["m-B", 20]]]);
      // A's lane is of a repo no longer live there; B's is B's.
      expect([a.lanes, b.lanes]).toEqual([[], [[20, [20, 21]]]]);
      expect([a.reviews, b.reviews]).toEqual([
        [Option.some(10), Option.some(10)],
        [Option.some(20), Option.some(20)],
      ]);
      expect([a.reviewsOfPrs, b.reviewsOfPrs]).toEqual([
        [[], ["fixed"]],
        [[], ["wrong"]],
      ]);
      expect([a.reviewStats.changes, b.reviewStats.changes]).toEqual([
        { fixed: 1, wrong: 0, intended: 0, dismissed: 0, open: 0 },
        { fixed: 0, wrong: 1, intended: 0, dismissed: 0, open: 0 },
      ]);
      expect([a.reviewStats.humans.waitP50Secs, b.reviewStats.humans.waitP50Secs]).toEqual([
        Option.some(10),
        Option.some(10 * 2),
      ]);
      // Back in A: A's lane shows again, B's does not.
      yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0 + 2);
      expect([(yield* seenBy(A)).lanes, (yield* seenBy(B)).lanes]).toEqual([[[10, [10]]], []]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRowForARepoItsInstallationNeverHadIsRefusedNotYet", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0);
      const p = yield* Projection;
      // Repo 7 is A's: B has no row of it, live or former.
      const r = yield* p.apply([
        exit(R, 1, 1, "merged", { installationId: B, enqueuedAt: T0 - 1000 }),
      ]);
      expect(r).toEqual({
        applied: 0,
        refused: [{ index: 0, reason: expect.stringContaining("not known"), retry: true }],
      });
      // Every method sees the same nothing.
      const b = yield* seenBy(B);
      expect([b.exits, b.stats, b.steps, b.byDay]).toEqual([[], [[0, 0, null]], [], [0]]);
      // Written once B knows it.
      yield* w.setHasConfig(B, { repoId: R, name: name("b/r") }, true, T0 + 1);
      expect((yield* p.apply([exit(R, 1, 1, "merged", { installationId: B })])).applied).toBe(1);
      // A, now former there, still takes rows still draining from before the transfer.
      expect((yield* p.apply([exit(R, 5, 5, "merged", { installationId: A })])).applied).toBe(1);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRunCountsForAnAuthorByItsOwnInstallationsExit", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const p = yield* Projection;
      yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0);
      yield* p.apply([
        exit(R, 1, 1, "merged", { installationId: A, summary: by("ann") }),
        spent(R, 2, 1, "fix", "3 turns", T0, A),
      ]);
      yield* w.setHasConfig(B, { repoId: R, name: name("b/r") }, true, T0 + 1);
      // B's PR 1, under the same repo id, is bob's.
      yield* p.apply([exit(R, 1, 1, "merged", { installationId: B, summary: by("bob") })]);
      const h = yield* History;
      const runs = (login: string) =>
        Effect.map(
          Effect.map(
            h.spendStats(A, { ...everything, author: Option.some(login) }, 30, NOW),
            (g) => g.rows,
          ),
          (s) => s.map((x) => x.runs),
        );
      expect([yield* runs("ann"), yield* runs("bob")]).toEqual([[1], []]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aPrIsFirstReviewedByItsOwnInstallationsReviews", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const p = yield* Projection;
      yield* w.setHasConfig(B, { repoId: R, name: name("b/r") }, true, T0);
      // B reviewed its PR 1 of repo 7 long ago.
      yield* p.apply([{ ...review(B, 1), createdAt: T0 - 60 * 24 * HOUR }]);
      yield* w.setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0 + 1);
      // A's PR 1 of repo 7, first reviewed in the window: A's own history decides.
      yield* p.apply([{ ...review(A, 5), createdAt: T0 }]);
      const h = yield* History;
      const ofPrs = yield* h.reviewsOfPrsSince(A, 30, NOW, 100, Option.none());
      expect(ofPrs.rows.map((r) => r.reviewId)).toEqual([5]);
      expect((yield* h.reviewStats(A, everything, 30, NOW)).prs).toBe(1);
      expect((yield* h.reviewsOfPrsSince(B, 30, NOW, 100, Option.none())).rows).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );
});
