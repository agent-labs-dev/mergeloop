// Ported from the `Store` tests in `crates/store/src/lib.rs` that exercise one repo's lanes,
// events, exits and label heads, and tests of what is new in the per-repo store.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { MAX_ROW_BYTES } from "../src/internal.ts";
import { type ExitQuery, RepoStore } from "../src/RepoStore.ts";
import type { StoreError } from "../src/StoreError.ts";
import { exec, HOUR, Stores, T0 } from "./support.ts";

const summary = (overrides: Partial<Lane.PrSummary> = {}): Lane.PrSummary => ({
  ...Lane.emptyPrSummary,
  ...overrides,
});

const query: ExitQuery = {
  outcomes: [],
  days: Option.some(30),
  before: Option.none(),
  limit: 10,
  pr: Option.none(),
  author: Option.none(),
};

const candidate = (number: PrNumber): Lane.Candidate => ({
  number,
  priority: false,
  hold: Option.none(),
  summary: Lane.emptyPrSummary,
  layers: [],
  pin: Option.none(),
  labeled: [],
});

describe("RepoStore", () => {
  it.effect("aPrHasLeftOnceItsExitFollowsItsLastJoining", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      // Never joined: an exit then is not a second one.
      expect(yield* store.hasLeft(7)).toBe(false);
      yield* store.record(7, "enqueued", "added", T0);
      expect(yield* store.hasLeft(7)).toBe(false);
      yield* store.recordExit(
        "main",
        7,
        "merged",
        "s",
        Option.none(),
        summary(),
        T0 + 1,
        yield* store.openEnqueue(7 as never),
      );
      expect(yield* store.hasLeft(7)).toBe(true);
      // Queued again: a new stay, not left yet.
      yield* store.record(7, "enqueued", "added", T0 + 2);
      expect(yield* store.hasLeft(7)).toBe(false);
      // Another PR is its own.
      expect(yield* store.hasLeft(8)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("anEnqueueIsOpenUntilItsExitAndEndsOnce", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const exit = (pr: number, joined: Option.Option<number>, at: number) =>
        store.recordExit("main", pr, "dequeued", "s", Option.none(), summary(), at, joined);
      const open = (pr: number) => store.openEnqueue(pr as PrNumber);
      expect(yield* open(7)).toEqual(Option.none());
      yield* store.record(7, "enqueued", "added", T0, "k1");
      // The same effect again is the same event.
      expect(yield* store.record(7, "enqueued", "added", T0 + 1, "k1")).toBe(false);
      yield* store.record(8, "enqueued", "added", T0);
      const first = Option.getOrThrow(yield* open(7));
      const other = Option.getOrThrow(yield* open(8));
      expect(other).toBeGreaterThan(first);
      yield* exit(7, Option.some(first), T0 + 2);
      expect(yield* open(7)).toEqual(Option.none());
      expect(yield* open(8)).toEqual(Option.some(other));
      // A second exit of that enqueue is refused, and leaves nothing behind.
      const twice = yield* exit(7, Option.some(first), T0 + 3).pipe(Effect.flip);
      expect(twice.message).toContain(`enqueue ${first}`);
      expect((yield* store.exits(query, T0 + 10)).length).toBe(1);
      // An exit before joining names none, as often as it happens.
      yield* exit(7, Option.none(), T0 + 4);
      yield* exit(7, Option.none(), T0 + 5);
      expect((yield* store.exits(query, T0 + 10)).length).toBe(3);
      // Joined again: a new enqueue, open until its own exit; the open one is the last.
      yield* store.record(7, "enqueued", "added", T0 + 6);
      const again = Option.getOrThrow(yield* open(7));
      expect(again).toBeGreaterThan(other);
      yield* store.record(7, "enqueued", "added", T0 + 7);
      expect(yield* open(7)).toEqual(Option.some(again + 1));
      // The last enqueue, ended or not: what a second exit is refused by.
      expect(yield* store.lastEnqueue(7 as PrNumber)).toEqual(Option.some(again + 1));
      yield* exit(7, Option.some(again + 1), T0 + 8);
      expect(yield* store.lastEnqueue(7 as PrNumber)).toEqual(Option.some(again + 1));
      expect(yield* store.lastEnqueue(9 as PrNumber)).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aLabelHeadIsTheLatestLabeling", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      expect(yield* store.labelHead(7, "mp")).toEqual(Option.none());
      yield* store.setLabelHead(7, "mp", "a");
      yield* store.setLabelHead(7, "mp", "b");
      yield* store.setLabelHead(7, "other", "c");
      expect(yield* store.labelHead(7, "mp")).toEqual(Option.some("b"));
      expect(yield* store.labelHead(8, "mp")).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aLabelHeadKeepsItsLabellingsTime", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      yield* store.setLabelHead(7, "mp", "a", 10);
      yield* store.setLabelHead(7, "mp", "b", 20);
      yield* store.setLabelHead(7, "retry-checks:failed", "x");
      yield* store.setLabelHead(8, "mp", "c", 30);
      // A time of 0 is a time; a row written without one has none.
      yield* store.setLabelHead(9, "mp", "d", 0);
      yield* store.setLabelHead(10, "mp", "e");
      expect(yield* store.labelling(7, "mp")).toEqual(
        Option.some({ head: "b", at: Option.some(20) }),
      );
      expect(yield* store.labelling(9, "mp")).toEqual(
        Option.some({ head: "d", at: Option.some(0) }),
      );
      expect(yield* store.labelling(10, "mp")).toEqual(
        Option.some({ head: "e", at: Option.none() }),
      );
      // A labelling with a time replaces one without, and one without replaces its time too.
      yield* store.setLabelHead(10, "mp", "f", 40);
      expect(yield* store.labelling(10, "mp")).toEqual(
        Option.some({ head: "f", at: Option.some(40) }),
      );
      yield* store.setLabelHead(10, "mp", "g");
      expect(yield* store.labelling(10, "mp")).toEqual(
        Option.some({ head: "g", at: Option.none() }),
      );
      expect(yield* store.labelRows).toEqual([
        { pr: 7, label: "mp", head: "b", at: Option.some(20) },
        { pr: 7, label: "retry-checks:failed", head: "x", at: Option.none() },
        { pr: 8, label: "mp", head: "c", at: Option.some(30) },
        { pr: 9, label: "mp", head: "d", at: Option.some(0) },
        { pr: 10, label: "mp", head: "g", at: Option.none() },
      ]);
      yield* store.clearLabelHead(7, "mp");
      expect(yield* store.labelHead(7, "mp")).toEqual(Option.none());
      yield* store.clearLabel("mp");
      expect(yield* store.labelHead(8, "mp")).toEqual(Option.none());
      expect(yield* store.labelHead(7, "retry-checks:failed")).toEqual(Option.some("x"));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("lanesAndEventsRoundTrip", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const [lane] = Lane.sync(Lane.emptyLane, [candidate(4)]);
      yield* store.saveLane("main", lane);
      expect(yield* store.loadLane("main")).toEqual(lane);
      expect((yield* store.lanes).map((l) => [l.trunk, l.lane])).toEqual([["main", lane]]);
      yield* store.saveLane("release", Lane.emptyLane);
      expect((yield* store.lanes).map((l) => l.trunk)).toEqual(["main", "release"]);
      yield* store.deleteLane("release");
      expect((yield* store.lanes).map((l) => [l.trunk, l.lane])).toEqual([["main", lane]]);

      yield* store.record(4, "enqueued", "hi", T0);
      yield* store.record(5, "enqueued", "other", T0);
      const events = yield* store.events(Option.some(4), 10);
      expect(events.length).toBe(1);
      expect(events[0]?.message).toBe("hi");
      expect(events[0]?.at).toBe("2026-12-08T12:00:00.000Z");
      expect((yield* store.events(Option.none(), 10)).length).toBe(2);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("exitsKeepThePrAndItsTimeInTheQueue", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const fixIt = summary({ title: "Fix it" });
      // An hour in the queue, all of it waiting.
      yield* store.record(1, "enqueued", "", T0 - HOUR);
      yield* store.record(1, "rebasing", "", T0);
      yield* store.record(1, "published", "", T0);
      const steps = yield* store.recordExit(
        "main",
        1,
        "merged",
        "abc",
        Option.none(),
        fixIt,
        T0,
        yield* store.openEnqueue(1 as never),
      );
      expect(Option.map(steps, (s) => s.waiting)).toEqual(Option.some(3600));
      yield* store.record(2, "enqueued", "", T0);
      yield* store.recordExit(
        "main",
        2,
        "ejected",
        "no",
        Option.some("h2"),
        fixIt,
        T0,
        yield* store.openEnqueue(2 as never),
      );
      // Ejected before it joined.
      const none = yield* store.recordExit(
        "main",
        3,
        "ejected",
        "fork",
        Option.none(),
        fixIt,
        T0,
        yield* store.openEnqueue(3 as never),
      );
      expect(none).toEqual(Option.none());
      yield* store.recordExit(
        "main",
        4,
        "dequeued",
        "",
        Option.none(),
        fixIt,
        T0,
        yield* store.openEnqueue(4 as never),
      );

      const prs = (q: ExitQuery) =>
        Effect.map(store.exits(q, T0), (exits) => exits.map((e) => e.pr));
      const exits = yield* store.exits(query, T0);
      expect(exits.map((e) => e.pr)).toEqual([4, 3, 2, 1]);
      const [four, three, two, one] = exits as [
        (typeof exits)[0],
        (typeof exits)[0],
        (typeof exits)[0],
        (typeof exits)[0],
      ];
      expect(one.summary).toEqual(fixIt);
      expect(one.detail).toBe("abc");
      expect(one.head).toEqual(Option.none());
      expect(two.head).toEqual(Option.some("h2"));
      expect(one.enqueuedAt).toEqual(Option.some("2026-12-08T11:00:00.000Z"));
      expect(three.enqueuedAt).toEqual(Option.none());
      expect(three.steps).toEqual(Option.none());
      expect(Option.map(one.steps, (s) => s.waiting)).toEqual(Option.some(3600));
      expect(four.outcome).toBe("dequeued");

      expect(yield* prs({ ...query, outcomes: ["ejected"] })).toEqual([3, 2]);
      expect(yield* prs({ ...query, before: Option.some(three.id), limit: 1 })).toEqual([2]);
      expect(yield* prs({ ...query, pr: Option.some(3) })).toEqual([3]);
      // Older than the window: none.
      expect(yield* prs({ ...query, days: Option.some(1) })).toEqual([4, 3, 2, 1]);
      expect(yield* Effect.map(store.exits(query, T0 + 31 * 24 * HOUR), (e) => e.length)).toBe(0);
      expect(
        yield* Effect.map(
          store.exits({ ...query, days: Option.none() }, T0 + 31 * 24 * HOUR),
          (e) => e.map((x) => x.pr),
        ),
      ).toEqual([4, 3, 2, 1]);

      // PR 2 joined again, and left again: its last exit counts.
      yield* store.record(2, "enqueued", "", T0);
      yield* store.recordExit(
        "main",
        2,
        "merged",
        "def",
        Option.none(),
        fixIt,
        T0,
        yield* store.openEnqueue(2 as never),
      );
      const last = yield* store.lastExits([2, 3, 9]);
      expect(last.map((e) => [e.pr, e.outcome, e.detail])).toEqual([
        [2, "merged", "def"],
        [3, "ejected", "fork"],
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("metricsSliceByAuthor", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const by = (login: string) =>
        summary({ author: Option.some({ login, avatarUrl: "", bot: false }) });
      yield* store.record(1, "enqueued", "", T0);
      yield* store.recordExit(
        "main",
        1,
        "merged",
        "abc",
        Option.none(),
        by("ann"),
        T0,
        yield* store.openEnqueue(1 as never),
      );
      yield* store.record(3, "enqueued", "", T0);
      yield* store.recordExit(
        "main",
        3,
        "merged",
        "def",
        Option.none(),
        by("bob"),
        T0,
        yield* store.openEnqueue(3 as never),
      );
      // A deleted account is nobody's.
      yield* store.recordExit(
        "main",
        4,
        "dequeued",
        "",
        Option.none(),
        summary(),
        T0,
        yield* store.openEnqueue(4 as never),
      );
      const exits = yield* store.exits({ ...query, author: Option.some("bob") }, T0);
      expect(exits.map((e) => e.pr)).toEqual([3]);
      const anns = yield* store.exits({ ...query, author: Option.some("ann") }, T0);
      expect(anns.map((e) => e.pr)).toEqual([1]);
    }).pipe(Effect.provide(Stores)),
  );

  // New in the per-repo store.

  it.effect("aReplayedStepRecordsItsEventOnce", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      expect(yield* store.record(1, "enqueued", "a", T0, "step-1")).toBe(true);
      expect(yield* store.record(1, "enqueued", "a", T0 + 5, "step-1")).toBe(false);
      // No key: no dedupe.
      expect(yield* store.record(1, "fix", "b", T0)).toBe(true);
      expect(yield* store.record(1, "fix", "b", T0)).toBe(true);
      expect((yield* store.events(Option.none(), 10)).map((e) => e.kind)).toEqual([
        "fix",
        "fix",
        "enqueued",
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aLaneCountsItsSaves", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      expect(yield* store.saveLane("main", Lane.emptyLane)).toBe(1);
      expect(yield* store.saveLane("main", Lane.emptyLane)).toBe(2);
      expect(yield* store.saveLane("next", Lane.emptyLane)).toBe(1);
      expect((yield* store.lanes).map((l) => [l.trunk, l.version])).toEqual([
        ["main", 2],
        ["next", 1],
      ]);
      // A lane deleted and saved again starts over.
      yield* store.deleteLane("main");
      expect(yield* store.saveLane("main", Lane.emptyLane)).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("anExitInTheSameMillisecondAsItsJoiningHasLeft", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      // Postgres compared times; a Worker's clock stands still within a step, so the store
      // compares the `enqueued` event the exit left from.
      yield* store.record(7, "enqueued", "", T0);
      yield* store.recordExit(
        "main",
        7,
        "ejected",
        "",
        Option.none(),
        summary(),
        T0,
        yield* store.openEnqueue(7 as never),
      );
      expect(yield* store.hasLeft(7)).toBe(true);
      yield* store.record(7, "enqueued", "", T0);
      expect(yield* store.hasLeft(7)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("lastExitsTakesMorePrsThanAStatementHasParameters", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const prs = Array.from({ length: 250 }, (_, i) => i + 1);
      for (const pr of [1, 120, 250]) {
        yield* store.recordExit(
          "main",
          pr,
          "dequeued",
          "",
          Option.none(),
          summary(),
          T0,
          yield* store.openEnqueue(pr as never),
        );
      }
      expect((yield* store.lastExits(prs)).map((e) => e.pr)).toEqual([1, 120, 250]);
      expect(yield* store.lastExits([])).toEqual([]);
      // Membership is by value: the JSON array's numbers match the INTEGER column.
      expect((yield* store.lastExits([120])).map((e) => e.pr)).toEqual([120]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("exitsFilterOnSeveralOutcomes", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      for (const [pr, outcome] of [
        [1, "merged"],
        [2, "ejected"],
        [3, "dequeued"],
      ] as const) {
        yield* store.recordExit(
          "main",
          pr,
          outcome,
          "",
          Option.none(),
          summary(),
          T0,
          yield* store.openEnqueue(pr as never),
        );
      }
      const exits = yield* store.exits({ ...query, outcomes: ["merged", "dequeued"] }, T0);
      expect(exits.map((e) => e.pr)).toEqual([3, 1]);
      // Outcomes compare exactly: no case folding, no pattern.
      expect(yield* store.exits({ ...query, outcomes: ["MERGED", "%"] }, T0)).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  // A deliberate choice, not parity: production Postgres sorts by its locale collation
  // (`a, b, B, é`); the store sorts by code point.
  it.effect("lanesSortByCodePoint", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      for (const trunk of ["b", "B", "a", "é"]) yield* store.saveLane(trunk, Lane.emptyLane);
      expect((yield* store.lanes).map((l) => l.trunk)).toEqual(["B", "a", "b", "é"]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aTransactionThatFailsWritesNothing", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const failed = yield* store
        .transaction(
          Effect.gen(function* () {
            yield* store.saveLane("main", Lane.emptyLane);
            yield* store.record(1, "enqueued", "", T0);
            return yield* Effect.fail("boom" as const);
          }),
        )
        .pipe(Effect.flip);
      expect(failed).toBe("boom");
      expect(yield* store.lanes).toEqual([]);
      expect(yield* store.events(Option.none(), 10)).toEqual([]);
      yield* store.transaction(
        Effect.all([store.saveLane("main", Lane.emptyLane), store.record(1, "enqueued", "", T0)]),
      );
      expect((yield* store.lanes).length).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("theStrictTablesRefuseAValueOfTheWrongType", () =>
    Effect.gen(function* () {
      const refused = yield* exec(
        "INSERT INTO events (pr, at, kind, message) VALUES ('seven', 0, 'k', 'm')",
      ).pipe(Effect.flip);
      expect(refused._tag).toBe("SqlError");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("metaKeepsTheRepo", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      expect(yield* store.meta("repo")).toEqual(Option.none());
      yield* store.setMeta("repo", "o/r");
      yield* store.setMeta("repo", "o/renamed");
      expect(yield* store.meta("repo")).toEqual(Option.some("o/renamed"));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aNegativeOrFractionalLimitIsRefused", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      yield* store.record(1, "enqueued", "", T0);
      // SQLite reads `LIMIT -1` as no limit; Postgres refused it, and Rust took a `u32`.
      const calls: ReadonlyArray<Effect.Effect<unknown, StoreError>> = [
        store.events(Option.none(), -1),
        store.events(Option.some(1), 1.5),
        store.exits({ ...query, limit: -1 }, T0),
        store.record(1, "fix", "", T0 + 0.5),
      ];
      for (const refused of calls) {
        const e = yield* Effect.flip(refused);
        expect([e._tag, e.message]).toEqual(["StoreError", expect.stringContaining("integer")]);
      }
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aLanePastTheSizeLimitIsRefusedBeforeItIsWritten", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const [lane] = Lane.sync(Lane.emptyLane, [
        { ...candidate(1), summary: summary({ title: "t".repeat(MAX_ROW_BYTES + 1) }) },
      ]);
      const e = yield* Effect.flip(store.saveLane("main", lane));
      expect([e._tag, e.table]).toEqual(["StoreError", "lanes"]);
      expect(e.bytes).toBeGreaterThan(MAX_ROW_BYTES);
      expect(yield* store.lanes).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("onePrsEventsAndExitsReadByTheirIndex", () =>
    Effect.gen(function* () {
      const plan = (q: string, ...params: ReadonlyArray<string | number>) =>
        Effect.map(exec(`EXPLAIN QUERY PLAN ${q}`, ...params), (rows) =>
          (rows as ReadonlyArray<{ detail: string }>).map((r) => r.detail).join("\n"),
        );
      // The statements `events` and `exits` run for one PR.
      expect(
        yield* plan(
          "SELECT pr, at, kind, message FROM events WHERE pr = ? ORDER BY seq DESC LIMIT ?",
          1,
          10,
        ),
      ).toContain("events_by_pr");
      expect(
        yield* plan(
          `SELECT seq FROM exits WHERE 1 = 1 AND outcome IN (SELECT value FROM json_each(?))
           AND pr = ? ORDER BY seq DESC LIMIT ?`,
          '["merged"]',
          1,
          10,
        ),
      ).toContain("exits_by_pr");
      // A filter left out is no `? IS NULL OR` the planner must see through.
      const store = yield* RepoStore;
      yield* store.record(1, "enqueued", "", T0);
      yield* store.record(2, "enqueued", "", T0);
      expect((yield* store.events(Option.some(2), 10)).map((e) => e.pr)).toEqual([2]);
    }).pipe(Effect.provide(Stores)),
  );
});
