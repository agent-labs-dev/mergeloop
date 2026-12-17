// The dashboard's spend, from the jobs' metered spend (`runs`), where the Rust summed what each
// job's own events said. Each difference from the Rust is on purpose, and said here.
import { describe, expect, it } from "@effect/vitest";
import { Metered } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { everything, History, MAX_GROUPS } from "../src/History.ts";
import { Projection, SHOWN_RUNS_MAX, SHOWN_TURNS_MAX } from "../src/Projection.ts";
import { event, metered, repo, run } from "./fixtures.ts";
import { exec, Services, T0 } from "./support.ts";

const stats = Effect.gen(function* () {
  const rows = (yield* (yield* History).spendStats(1, everything, 30, T0)).rows;
  return rows.map((r) => ({
    task: r.task,
    runs: r.runs,
    failed: r.failed,
    turns: r.turns,
    costUsd: r.costUsd,
    unpriced: r.unpriced,
  }));
});

describe("spend stats, from the meter", () => {
  it.effect("unlike the Rust, the cost is the meter's, never what the job's event says", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        event(1, 1, 1, "fix", "2 turns, $5.00, by m at high effort"),
        run(1, "job-1", 1, { metered: metered({ amount: 0.5 }) }),
      ]);
      expect(yield* stats).toEqual([
        { task: "fix", runs: 1, failed: 0, turns: 3, costUsd: 0.5, unpriced: 0 },
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("an event is kept as it is, with nothing read from it of a run", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        event(1, 1, 1, "fix", "2 turns, $5.00, by m at high effort"),
      ]);
      const columns = (yield* exec("SELECT name FROM pragma_table_info('events')")).map(
        (c) => c.name,
      );
      expect(columns).toEqual([
        "id",
        "installation_id",
        "repo_id",
        "seq",
        "pr",
        "at",
        "kind",
        "message",
      ]);
      expect(yield* stats).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("a job of many agent runs is one cost, and the runs its events told of", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        run(1, "review-1", 1, {
          task: "review",
          metered: metered({ amount: 2 }),
          shown: { runs: 4, failed: 1, turns: 40 },
        }),
      ]);
      expect(yield* stats).toEqual([
        { task: "review", runs: 4, failed: 1, turns: 40, costUsd: 2, unpriced: 0 },
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("a job counted in tokens has no cost: its runs are the unpriced", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        run(1, "job-1", 1, {
          metered: metered({ unit: "tokens", amount: 90_000 }),
          shown: { runs: 2, failed: 0, turns: 5 },
        }),
        run(1, "job-2", 2, { metered: metered({ amount: 0.25 }) }),
      ]);
      expect(yield* stats).toEqual([
        { task: "fix", runs: 3, failed: 0, turns: 8, costUsd: 0.25, unpriced: 2 },
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("a job that made no call and told of no run is none: no agent was at work", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      const none = metered({ unit: null, amount: 0, tokens: Metered.NO_TOKENS, responses: 0 });
      yield* (yield* Projection).apply([
        run(1, "job-1", 1, { metered: none, shown: { runs: 0, failed: 0, turns: 0 } }),
      ]);
      expect(yield* stats).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("a job that spent but told of no run is the one run the meter proves", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        run(1, "job-1", 1, {
          metered: metered({ amount: 1.5 }),
          shown: { runs: 0, failed: 0, turns: 0 },
        }),
        run(1, "job-2", 2, {
          metered: metered({ unit: "tokens", amount: 90_000 }),
          shown: { runs: 0, failed: 0, turns: 0 },
        }),
      ]);
      expect(yield* stats).toEqual([
        { task: "fix", runs: 2, failed: 0, turns: 0, costUsd: 1.5, unpriced: 1 },
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect(
    "a job the meter shows did no work is none, whatever it says: a refusal at nothing",
    () =>
      Effect.gen(function* () {
        yield* repo(1, 1, "o/a");
        yield* (yield* Projection).apply([
          run(1, "job-1", 1, {
            metered: metered({ amount: 0, tokens: Metered.NO_TOKENS, refusals: 1, responses: 0 }),
            shown: { runs: 5, failed: 0, turns: 50 },
          }),
        ]);
        expect(yield* stats).toEqual([]);
      }).pipe(Effect.provide(Services)),
  );

  it.effect("the groups kept are those that spent the most, never those that said the most", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        ...Array.from({ length: MAX_GROUPS }, (_, i) =>
          run(1, `loud-${i}`, i + 1, {
            metered: metered({ amount: 0.01, model: `loud-${i}` }),
            shown: { runs: 1_000, failed: 0, turns: 1_000 },
          }),
        ),
        run(1, "quiet", 999, {
          metered: metered({ amount: 50, model: "quiet" }),
          shown: { runs: 0, failed: 0, turns: 0 },
        }),
      ]);
      const s = yield* (yield* History).spendStats(1, everything, 30, T0);
      expect(s.truncated).toBe(true);
      expect(s.rows.some((r) => Option.getOrNull(r.model) === "quiet" && r.costUsd === 50)).toBe(
        true,
      );
    }).pipe(Effect.provide(Services)),
  );

  it.effect("two models at one effort, on one task, are two groups", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        run(1, "job-1", 1, { metered: metered({ model: "m1", amount: 1 }) }),
        run(1, "job-2", 2, { metered: metered({ model: "m2", amount: 2 }) }),
      ]);
      const rows = (yield* (yield* History).spendStats(1, everything, 30, T0)).rows;
      expect(rows.map((r) => [Option.getOrNull(r.model), r.costUsd])).toEqual([
        ["m1", 1],
        ["m2", 2],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("no sum of what jobs say overflows: turns at their bound, over many jobs", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply(
        Array.from({ length: 3_000 }, (_, i) =>
          run(1, `big-${i}`, i + 1, {
            shown: { runs: SHOWN_RUNS_MAX, failed: 0, turns: SHOWN_TURNS_MAX },
          }),
        ),
      );
      const rows = (yield* (yield* History).spendStats(1, everything, 30, T0)).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.turns).toBe(3_000 * SHOWN_TURNS_MAX);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("each attempt of a job counts what it spent", () =>
    Effect.gen(function* () {
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        run(1, "job-1", 1, { metered: metered({ amount: 0.5, cut: 1 }) }),
        run(1, "job-1", 1, { attempt: 2, metered: metered({ amount: 0.75 }) }),
      ]);
      expect((yield* stats).map((s) => [s.runs, s.costUsd])).toEqual([[2, 1.25]]);
    }).pipe(Effect.provide(Services)),
  );
});
