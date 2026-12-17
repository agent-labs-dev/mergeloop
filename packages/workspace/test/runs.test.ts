// A job's metered spend in history: one row per attempt, under the job's key, written once by its
// requester; what the refund rule reads of it; and what the job's own events add, for display.
import { describe, expect, it } from "@effect/vitest";
import { Metered, Spend } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { History } from "../src/History.ts";
import {
  JOB_KEY_MAX,
  Projection,
  SHOWN_RUNS_MAX,
  SHOWN_TURNS_MAX,
  shownOf,
} from "../src/Projection.ts";
import { RETENTION_MS, Retention } from "../src/Retention.ts";
import { INSTALLATION, metered, repo, run } from "./fixtures.ts";
import { exec, Services, T0 } from "./support.ts";

const stored = () => exec("SELECT * FROM runs ORDER BY id");

describe("a run's row", () => {
  it.effect(
    "holds the meter's summary, the tokens by kind, and the job's display-only counts",
    () =>
      Effect.gen(function* () {
        yield* repo(INSTALLATION, 1, "o/a");
        const applied = yield* (yield* Projection).apply([
          run(1, "job-1", 7, {
            task: "review",
            shown: { runs: 4, failed: 1, turns: 30 },
            metered: metered({ cut: 2, refusals: 1, responses: 3 }),
          }),
        ]);
        expect(applied).toEqual({ applied: 1, refused: [] });
        expect(yield* stored()).toEqual([
          {
            id: 1,
            installation_id: INSTALLATION,
            repo_id: 1,
            job_key: "job-1",
            attempt: 1,
            pr: 7,
            at: T0,
            task: "review",
            model: "m",
            effort: "high",
            unit: "usd",
            amount: 0.5,
            input: 100,
            cache_read: 2000,
            cache_write: 50,
            cache_write_long: 25,
            output: 40,
            refusals: 1,
            responses: 3,
            cut: 2,
            shown_runs: 4,
            shown_failed: 1,
            shown_turns: 30,
          },
        ]);
      }).pipe(Effect.provide(Services)),
  );

  it.effect("is written once: a replay, even one that says otherwise, changes nothing", () =>
    Effect.gen(function* () {
      yield* repo(INSTALLATION, 1, "o/a");
      const p = yield* Projection;
      yield* p.apply([run(1, "job-1", 7)]);
      const again = yield* p.apply([run(1, "job-1", 7, { metered: metered({ amount: 9 }) })]);
      expect(again).toEqual({ applied: 1, refused: [] });
      const rows = yield* stored();
      expect(rows.map((r) => [r.attempt, r.amount])).toEqual([[1, 0.5]]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("each attempt of a job is its own row", () =>
    Effect.gen(function* () {
      yield* repo(INSTALLATION, 1, "o/a");
      yield* (yield* Projection).apply([
        run(1, "job-1", 7),
        run(1, "job-1", 7, { attempt: 2, metered: metered({ amount: 0.25 }) }),
      ]);
      expect((yield* stored()).map((r) => [r.attempt, r.amount])).toEqual([
        [1, 0.5],
        [2, 0.25],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("an unpriced model's run is stored in tokens", () =>
    Effect.gen(function* () {
      yield* repo(INSTALLATION, 1, "o/a");
      yield* (yield* Projection).apply([
        run(1, "job-1", 7, { metered: metered({ unit: "tokens", amount: 12_000 }) }),
      ]);
      expect((yield* stored()).map((r) => [r.unit, r.amount])).toEqual([["tokens", 12_000]]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("a job that made no call is stored with no unit", () =>
    Effect.gen(function* () {
      yield* repo(INSTALLATION, 1, "o/a");
      const none = metered({ unit: null, amount: 0, tokens: Metered.NO_TOKENS, responses: 0 });
      yield* (yield* Projection).apply([run(1, "job-1", 7, { metered: none })]);
      expect((yield* stored()).map((r) => [r.unit, r.amount])).toEqual([[null, 0]]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("is refused, and keeps no other row out, when it does not read", () =>
    Effect.gen(function* () {
      yield* repo(INSTALLATION, 1, "o/a");
      const bad = [
        run(1, "", 7),
        run(1, "k".repeat(JOB_KEY_MAX + 1), 7),
        run(1, "job-2", 7, { metered: { ...metered(), amount: -1 } }),
        run(1, "job-3", 7, { metered: { ...metered(), model: "" } }),
        run(1, "job-4", 7, { metered: { ...metered(), extra: 1 } as Metered.Summary }),
        run(1, "job-5", 7, { shown: { runs: 1, failed: 2, turns: 0 } }),
        run(1, "job-6", 7, { attempt: -1 }),
        run(1, "job-7", 7, { task: "deploy" as Spend.SpendTask }),
        run(1, "job-9", 7, { shown: { runs: 1, failed: 0, turns: -1 } }),
        run(1, "job-10", 7, { shown: { runs: 1.5, failed: 0, turns: 0 } }),
        run(1, "job-11", 7, { shown: { runs: SHOWN_RUNS_MAX + 1, failed: 0, turns: 0 } }),
        run(1, "job-12", 7, { shown: { runs: 1, failed: 0, turns: SHOWN_TURNS_MAX + 1 } }),
        run(1, "job-13", 7, { effort: Option.some("e".repeat(65)) }),
      ];
      const applied = yield* (yield* Projection).apply([...bad, run(1, "job-8", 7)]);
      expect(applied.refused.map((r) => [r.index, r.retry])).toEqual(bad.map((_, i) => [i, false]));
      expect((yield* stored()).map((r) => r.job_key)).toEqual(["job-8"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("its shown counts at their bounds, and an effort at its bound, fit", () =>
    Effect.gen(function* () {
      yield* repo(INSTALLATION, 1, "o/a");
      const applied = yield* (yield* Projection).apply([
        run(1, "job-1", 7, {
          shown: { runs: SHOWN_RUNS_MAX, failed: 0, turns: SHOWN_TURNS_MAX },
          effort: Option.some("e".repeat(64)),
        }),
      ]);
      expect(applied.refused).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("a job key of the bound fits", () =>
    Effect.gen(function* () {
      yield* repo(INSTALLATION, 1, "o/a");
      const applied = yield* (yield* Projection).apply([run(1, "k".repeat(JOB_KEY_MAX), 7)]);
      expect(applied.refused).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("of a repository its installation does not know waits, as every projection", () =>
    Effect.gen(function* () {
      const applied = yield* (yield* Projection).apply([run(1, "job-1", 7)]);
      expect(applied.refused.map((r) => r.retry)).toEqual([true]);
    }).pipe(Effect.provide(Services)),
  );
});

describe("a job's calls, as the refund rule reads them", () => {
  it.effect("none until an attempt is written", () =>
    Effect.gen(function* () {
      expect(yield* (yield* History).calls(INSTALLATION, "job-1")).toEqual(Option.none());
    }).pipe(Effect.provide(Services)),
  );

  it.effect("summed over every attempt of the job", () =>
    Effect.gen(function* () {
      yield* repo(INSTALLATION, 1, "o/a");
      yield* (yield* Projection).apply([
        run(1, "job-1", 7, { metered: metered({ refusals: 2, responses: 0 }) }),
        run(1, "job-1", 7, { attempt: 2, metered: metered({ refusals: 1, responses: 4 }) }),
        run(1, "job-2", 7, { metered: metered({ refusals: 5, responses: 0 }) }),
      ]);
      expect(yield* (yield* History).calls(INSTALLATION, "job-1")).toEqual(
        Option.some({ refusals: 3, responses: 4 }),
      );
    }).pipe(Effect.provide(Services)),
  );

  it.effect("of the installation's own runs only", () =>
    Effect.gen(function* () {
      yield* repo(2, 1, "o/a");
      yield* (yield* Projection).apply([run(1, "job-1", 7, { installationId: 2 })]);
      const h = yield* History;
      expect(yield* h.calls(INSTALLATION, "job-1")).toEqual(Option.none());
      expect(Option.isSome(yield* h.calls(2, "job-1"))).toBe(true);
    }).pipe(Effect.provide(Services)),
  );
});

describe("what the job's events say of its agent runs", () => {
  const spend = (done: boolean, turns: number): { kind: string; message: string } => {
    const s: Spend.Spend = {
      task: "review",
      done,
      files: "",
      turns,
      costUsd: Option.some(0.1),
      model: Option.some("m"),
      effort: Option.some("high"),
    };
    return { kind: Spend.kind(s), message: Spend.message(s) };
  };

  it("counts each event that tells of a run, its failures and its turns", () => {
    expect(
      shownOf([
        spend(true, 10),
        { kind: "verified", message: "f1: 2 of 3 hold" },
        spend(false, 4),
        spend(true, 1),
      ]),
    ).toEqual({ runs: 3, failed: 1, turns: 15 });
  });

  it("none from a job that told of no run", () => {
    expect(shownOf([{ kind: "enqueued", message: "" }])).toEqual({ runs: 0, failed: 0, turns: 0 });
  });
});

describe("retention", () => {
  it.effect("runs older than history is kept go with the rest of it", () =>
    Effect.gen(function* () {
      yield* repo(INSTALLATION, 1, "o/a");
      yield* (yield* Projection).apply([
        run(1, "old", 7, { at: T0 - 1 }),
        run(1, "edge", 7, { at: T0 }),
      ]);
      const r = yield* Retention;
      while ((yield* r.prune(T0 + RETENTION_MS, 10)).remaining > 0) {}
      expect((yield* stored()).map((x) => x.job_key)).toEqual(["edge"]);
    }).pipe(Effect.provide(Services)),
  );
});
