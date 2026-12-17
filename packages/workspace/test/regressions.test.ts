// Round four's findings: bugs in round three's code, the bounds it lacked, and the mutations
// that survived it. Each test failed on f805d508.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import type { StoreError } from "@mergeloop/store/errors";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "../src/Batch.ts";
import { Billing } from "../src/Billing.ts";
import { everything, History, MAX_DAYS, MAX_GROUPS, type Slice } from "../src/History.ts";
import { LIST_BYTES, MAX_VALUE_BYTES, rowOverhead } from "../src/internal.ts";
import { type LaneRow, Projection } from "../src/Projection.ts";
import { Redeliveries } from "../src/Redeliveries.ts";
import { PROJECTIONS, RETENTION_MS, Retention } from "../src/Retention.ts";
import { Sessions } from "../src/Sessions.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { by, event, exit, INSTALLATION, name, repo, summary } from "./fixtures.ts";
import { exec, Services, T0 } from "./support.ts";

const NOW = T0 + 1;

const count = (table: string) =>
  Effect.map(exec(`SELECT count(*) AS n FROM ${table}`), (rows) => rows[0]?.n);

const laneRow = (lane: Option.Option<Lane.Lane>, version = 1, trunk = "main"): LaneRow => ({
  _tag: "Lane",
  installationId: INSTALLATION,
  repoId: 1,
  trunk,
  lane,
  version,
  at: T0,
});

/** The services, with a `Batch` that runs `before` ahead of every batch. */
const racing = <R>(before: Effect.Effect<unknown, unknown, R>) =>
  Effect.gen(function* () {
    const real = yield* Batch;
    const context = yield* Effect.context<R>();
    const batch = Layer.succeed(
      Batch,
      Batch.of({
        run: (statements) =>
          Effect.andThen(
            Effect.orDie(Effect.provideContext(before, context)),
            real.run(statements),
          ),
      }),
    );
    return Layer.fresh(Projection.layer).pipe(Layer.provide(batch));
  });

describe("bugs", () => {
  it.effect("1: pruneKeepsAGoneReposRowUntilItsStepRowsAreGone", () =>
    Effect.gen(function* () {
      const r = yield* Retention;
      const w = yield* Workspaces;
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply(
        [1, 2, 3].map((s) => exit(1, s, s, "merged", { steps: { waiting: 1 }, at: T0 })),
      );
      // Only the step rows left, as after an exit deleted alone.
      yield* exec("DELETE FROM exits");
      yield* w.forget(1, 1, T0 - 1);
      const late = T0 + RETENTION_MS;
      for (let i = 0; i < 10 && (yield* r.prune(late, 1)).remaining > 0; i++) {}
      expect([yield* count("exit_steps"), yield* count("repos")]).toEqual([0, 0]);
    }).pipe(Effect.provide(Services)),
  );

  it("1: everyTableKeyedByInstallationAndRepoIsAProjection", () => {
    expect([...PROJECTIONS].sort()).toEqual(
      [
        "events",
        "exit_steps",
        "exits",
        "lane_entries",
        "lane_views",
        "review_facts",
        "runs",
      ].sort(),
    );
  });

  it.effect("2: aRepoPrunedBetweenTheCheckAndTheBatchLandsNothingAndSaysSo", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      const sql = yield* SqlClient.SqlClient;
      // Another Worker's prune deletes the repo's row after `apply` read it.
      const layer = yield* racing(sql`DELETE FROM repos WHERE repo_id = 1`);
      const applied = yield* Effect.provide(
        Effect.gen(function* () {
          return yield* (yield* Projection).apply([
            event(1, 1, 1, "fix", "1 turns"),
            exit(1, 2, 1, "merged", { steps: { waiting: 1 } }),
            laneRow(Option.some(Lane.emptyLane)),
            {
              _tag: "Review",
              installationId: INSTALLATION,
              repoId: 1,
              reviewId: 1,
              number: 1,
              status: "approved",
              answered: false,
              waitedSecs: Option.none(),
              findings: [],
              answers: {},
              createdAt: T0,
              version: 1,
            },
          ]);
        }),
        layer,
      );
      expect(applied.applied).toBe(0);
      expect(applied.refused.map((r) => [r.index, r.retry])).toEqual([
        [0, true],
        [1, true],
        [2, true],
        [3, true],
      ]);
      for (const t of [
        "events",
        "exits",
        "exit_steps",
        "lane_views",
        "lane_entries",
        "review_facts",
      ]) {
        expect(yield* count(t), t).toBe(0);
      }
    }).pipe(Effect.provide(Services)),
  );

  it.effect("2: aRowIsKnownByItsOwnInstallationsRowNotAnothers", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      // Repo 1 was installation 1's, now 2's: 1 holds a former row of it.
      yield* w.setHasConfig(1, { repoId: 1, name: name("o/a") }, true, T0);
      yield* w.setHasConfig(2, { repoId: 1, name: name("o/b") }, true, T0 + 1);
      const sql = yield* SqlClient.SqlClient;
      // Installation 1's former row is pruned after `apply` read it; 2's live row stays.
      const layer = yield* racing(sql`DELETE FROM repos WHERE installation_id = 1`);
      const applied = yield* Effect.provide(
        Effect.gen(function* () {
          return yield* (yield* Projection).apply([
            event(1, 1, 1, "fix", "1 turns"),
            exit(1, 2, 1, "merged"),
            laneRow(Option.some(Lane.emptyLane)),
          ]);
        }),
        layer,
      );
      expect(applied.applied).toBe(0);
      for (const t of ["events", "exits", "lane_views"]) expect(yield* count(t), t).toBe(0);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("3: aWithinListAtTheBoundWorksForEveryStatistic", () =>
    Effect.gen(function* () {
      const h = yield* History;
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        exit(1, 1, 1, "merged", {
          summary: by("ann"),
          enqueuedAt: T0 - 1000,
          steps: { waiting: 1 },
        }),
        event(1, 2, 1, "fix", "2 turns"),
      ]);
      // Repo 1, and filler ids up to the bound.
      // Each filler id is 8 bytes as JSON with its comma.
      const ids = [
        1,
        ...Array.from({ length: Math.floor((LIST_BYTES - 16) / 8) }, (_, i) => 1_000_000 + i),
      ];
      expect(JSON.stringify(ids).length).toBeLessThanOrEqual(LIST_BYTES);
      expect(JSON.stringify(ids).length).toBeGreaterThan(LIST_BYTES - 64);
      const within: Slice = { ...everything, within: Option.some(ids) };
      expect((yield* h.exitStats(1, within, 30, 0, NOW)).rows.at(-1)?.merged).toBe(1);
      expect((yield* h.developerStats(1, within, 30, NOW)).rows.length).toBe(1);
      expect((yield* h.stepStats(1, within, 30, NOW)).length).toBe(1);
      expect(yield* h.mergedByDay(1, within, 1, NOW)).toEqual([1]);
      expect((yield* h.spendStats(1, within, 30, NOW)).rows.length).toBe(1);
      expect((yield* h.reviewStats(1, within, 30, NOW)).prs).toBe(0);
      const q = {
        installationId: 1,
        slice: within,
        outcomes: [],
        days: Option.none<number>(),
        before: Option.none<number>(),
        limit: 10,
        pr: Option.none<number>(),
      };
      expect((yield* h.exits(q, NOW)).length).toBe(1);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("4: groupsThatTradePlacesAreStillOneSnapshot", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      const sql = yield* SqlClient.SqlClient;
      const p = yield* Projection;
      // ann 2 exits, bob 1: between the reads, bob gains 2 and passes ann. Same groups.
      yield* p.apply([
        exit(1, 1, 1, "merged", { summary: by("ann") }),
        exit(1, 2, 2, "merged", { summary: by("ann") }),
        exit(1, 3, 3, "merged", { summary: by("bob") }),
      ]);
      let seq = 100;
      const real = yield* Batch;
      const context = yield* Effect.context<never>();
      void context;
      const batch = Layer.succeed(
        Batch,
        Batch.of({
          run: (statements) =>
            Effect.andThen(
              Effect.orDie(
                Effect.forEach(
                  [seq++, seq++],
                  (s) =>
                    sql`INSERT INTO exits (installation_id, repo_id, seq, trunk, pr, outcome, detail,
                      summary, author_login, at)
                    SELECT installation_id, repo_id, ${s}, trunk, ${s}, outcome, detail, summary,
                      author_login, at FROM exits WHERE seq = 3`,
                ),
              ),
              real.run(statements),
            ),
        }),
      );
      const devs = yield* Effect.provide(
        Effect.gen(function* () {
          return yield* (yield* History).developerStats(1, everything, 30, NOW);
        }),
        Layer.fresh(History.layer).pipe(Layer.provide(batch)),
      );
      expect(devs.rows.map((d) => [d.author.login, d.merged])).toEqual([
        ["ann", 2],
        ["bob", 3],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("5: aLaneHeaderCountsItsWriterAsWritten", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      // A header exactly at the limit, counting the trunk and the 36-byte writer token.
      const empty = JSON.stringify({ ...Lane.emptyLane, entries: undefined });
      void empty;
      const base = (yield* (yield* Projection).apply([laneRow(Option.some(Lane.emptyLane))]))
        .applied;
      expect(base).toBe(1);
      const header = (branch: string) => ({
        ...Lane.emptyLane,
        batchBranch: Option.some(branch),
      });
      const headerJson = (branch: string) =>
        JSON.stringify({
          bisect: null,
          batch_branch: branch,
          batch_pr: null,
          batch_built: null,
          merging: null,
        });
      // Room for the header: the limit, less the record's overhead, the trunk and the token.
      const room = MAX_VALUE_BYTES - rowOverhead("lane_views") - 4 - 36;
      const branch = "b".repeat(room - headerJson("").length + 1);
      const r = yield* (yield* Projection).apply([laneRow(Option.some(header(branch)), 2)]);
      expect(r.refused.map((x) => x.reason)).toEqual([expect.stringContaining("limit")]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("6: aPageOfLanesReadsNoEntryOfTheNextPage", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      const lane = Lane.sync(Lane.emptyLane, [
        {
          number: 1,
          priority: false,
          hold: Option.none(),
          summary: summary(),
          layers: [],
          pin: Option.none(),
          labeled: [],
        },
      ])[0];
      yield* (yield* Projection).apply([
        laneRow(Option.some(lane), 1, "a"),
        laneRow(Option.some(lane), 1, "b"),
      ]);
      // The sentinel lane's entry is not even parseable: a page that read it would fail.
      yield* exec("UPDATE lane_entries SET entry = 'not json' WHERE trunk = 'b'");
      const page = yield* (yield* History).lanes(1, 1, Option.none());
      expect([page.rows.map((l) => l.trunk), Option.isSome(page.next)]).toEqual([["a"], true]);
    }).pipe(Effect.provide(Services)),
  );
});

describe("bounds", () => {
  it.effect("pagedReadsAndSweepsRefuseALimitBelowOneOrPastTheirBound", () =>
    Effect.gen(function* () {
      const h = yield* History;
      const q = {
        installationId: 1,
        slice: everything,
        outcomes: [],
        days: Option.none<number>(),
        before: Option.none<number>(),
        pr: Option.none<number>(),
      };
      const calls: ReadonlyArray<Effect.Effect<unknown, StoreError>> = [
        h.exits({ ...q, limit: 0 }, NOW),
        h.exits({ ...q, limit: 1_001 }, NOW),
        (yield* Redeliveries).take([], NOW, 0),
        (yield* Redeliveries).take([], NOW, 1_001),
        h.mergedByDay(1, everything, MAX_DAYS + 1, NOW),
        h.lanes(1, 0, Option.none()),
        (yield* Retention).prune(NOW, 0),
        (yield* Retention).forgetInstallation(1, NOW, 0),
        (yield* Sessions).deleteExpired(NOW, 0),
        (yield* Billing).pruneFairUse(NOW, 0),
        (yield* Redeliveries).prune(NOW, 0),
      ];
      for (const call of calls) expect((yield* Effect.flip(call))._tag).toBe("StoreError");
      expect((yield* h.mergedByDay(1, everything, MAX_DAYS, NOW)).length).toBe(MAX_DAYS);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("spendStatsKeepsItsLargestGroupsAndFlagsTheRest", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply(
        Array.from({ length: MAX_GROUPS + 1 }, (_, i) =>
          event(1, i + 1, 1, "fix", `1 turns, $0.50, by model-${i} at high effort`),
        ),
      );
      const s = yield* (yield* History).spendStats(1, everything, 30, NOW);
      expect([s.rows.length, s.truncated]).toEqual([MAX_GROUPS, true]);
    }).pipe(Effect.provide(Services)),
  );
});

describe("surviving mutations", () => {
  it.effect("M18: exactlyMaxGroupsIsNotTruncated", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply(
        Array.from({ length: MAX_GROUPS }, (_, i) =>
          exit(1, i + 1, i + 1, "merged", { summary: by(`d${i}`) }),
        ),
      );
      const d = yield* (yield* History).developerStats(1, everything, 30, NOW);
      expect([d.rows.length, d.truncated]).toEqual([MAX_GROUPS, false]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("M19: twoChangesInARowThenASteadyReadSucceeds", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([exit(1, 1, 1, "merged", { summary: by("ann") })]);
      const sql = yield* SqlClient.SqlClient;
      const real = yield* Batch;
      let calls = 0;
      const batch = Layer.succeed(
        Batch,
        Batch.of({
          run: (statements) =>
            Effect.andThen(
              calls++ < 2
                ? Effect.orDie(sql`INSERT INTO exits (installation_id, repo_id, seq, trunk, pr,
                    outcome, detail, summary, author_login, at)
                  SELECT installation_id, repo_id, ${50 + calls}, trunk, ${50 + calls}, outcome,
                    detail, summary, ${`new${calls}`}, at FROM exits WHERE seq = 1`)
                : Effect.void,
              real.run(statements),
            ),
        }),
      );
      const d = yield* Effect.provide(
        Effect.gen(function* () {
          return yield* (yield* History).developerStats(1, everything, 30, NOW);
        }),
        Layer.fresh(History.layer).pipe(Layer.provide(batch)),
      );
      expect([d.rows.length, calls]).toEqual([3, 3]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("M25: remainingCountsTheRecentRowsOfAGoneRepo", () =>
    Effect.gen(function* () {
      const r = yield* Retention;
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([exit(1, 1, 1, "merged"), exit(1, 2, 2, "merged")]);
      yield* (yield* Workspaces).forget(1, 1, T0 - 1);
      // The exits are recent; only their repository is old. One goes; the other and the repo's
      // row are still due, each counted once.
      const first = yield* r.prune(T0 + RETENTION_MS, 1);
      expect(first).toEqual({ deleted: 1, remaining: 2 });
    }).pipe(Effect.provide(Services)),
  );

  it.effect("M28: seatsPageThroughLoginsThatDifferOnlyInCase", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      for (const login of ["Bob", "bob", "cy"]) yield* b.addSeat(1, login, T0);
      const seen: Array<string> = [];
      let after = Option.none<string>();
      for (let i = 0; i < 5; i++) {
        const page = yield* b.seats(1, 1, after);
        seen.push(...page.rows);
        if (Option.isNone(page.next)) break;
        after = page.next;
      }
      expect(seen).toEqual(["Bob", "bob", "cy"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("M30: exactlyLimitPendingIsNoMore", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      const page = yield* r.take(
        [3, 2].map((id) => ({ id, guid: `g${id}`, delivered: false })),
        T0,
        2,
      );
      expect([page.redeliver.length, page.more]).toEqual([2, false]);
    }).pipe(Effect.provide(Services)),
  );
});
