// What the agents spent, as `/history/stats` answers it, from the jobs' metered spend: the proxy's
// record of each job, which its requester writes once the job's result is delivered. The answer's
// shape is the Rust's; what fills it differs from the Rust on purpose, and each difference is said.
import { describe, it } from "@effect/vitest";
import type { Metered } from "@mergeloop/core";
import { Projection, type RunRow } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { expect } from "vitest";
import { eventRow, known, project } from "./seed.ts";
import { app, req, session, T0 } from "./support.ts";

// biome-ignore lint/suspicious/noExplicitAny: a JSON answer, read field by field.
type Json = any;
const OR = { installationId: 1, repoId: 501 };

const metered = (over: Partial<Metered.Summary> = {}): Metered.Summary => ({
  unit: "usd",
  amount: 0.5,
  tokens: { input: 100, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 50 },
  model: "m",
  refusals: 0,
  responses: 1,
  cut: 0,
  ...over,
});

const runRow = (jobKey: string, over: Partial<RunRow> = {}): RunRow => ({
  _tag: "Run",
  ...OR,
  jobKey,
  attempt: 1,
  pr: 1,
  at: T0 - 1000,
  task: "fix",
  effort: Option.some("high"),
  metered: metered(),
  shown: { runs: 1, failed: 0, turns: 2 },
  ...over,
});

/** The `llms` of `/history/stats` over `rows`. */
const llms = (rows: Parameters<typeof project>[0]) => {
  const a = app();
  return a.run(
    Effect.gen(function* () {
      yield* session("tok");
      yield* known(1, 501, "o/r");
      yield* project(rows);
      const res = yield* a.fetch(
        req("GET", "/api/w/1/history/stats?days=30", { headers: { cookie: "mp_session=tok" } }),
      );
      return (JSON.parse(res.text) as Json).llms as Json;
    }),
  );
};

describe("what the agents spent", () => {
  it.effect("is the meter's cost, with no event of the job's needed", () =>
    Effect.gen(function* () {
      const got = yield* llms([runRow("job-1", { metered: metered({ amount: 1.25 }) })]);
      expect(got).toEqual([
        {
          model: "m",
          effort: "high",
          rebase: { runs: 0, failed: 0, turns: 0, cost_usd: 0, unpriced: 0 },
          fix: { runs: 1, failed: 0, turns: 2, cost_usd: 1.25, unpriced: 0 },
          review: { runs: 0, failed: 0, turns: 0, cost_usd: 0, unpriced: 0 },
        },
      ]);
    }),
  );

  it.effect("unlike the Rust, never what a job's event says it cost", () =>
    Effect.gen(function* () {
      // An event the job wrote, claiming more than it spent: shown in the job's events, never
      // summed. Only a job's run row is counted.
      const event = eventRow(OR, 1, 1, "fix", "2 turns, $9.00, by m at high effort", T0 - 1000);
      const a = app();
      const got = yield* a.run(
        Effect.gen(function* () {
          yield* session("tok");
          yield* known(1, 501, "o/r");
          // Written as the repository object writes a job: its events, then its run. Not through
          // `project`, which writes each event's run as the Rust read it.
          yield* (yield* Projection).apply([event, runRow("job-1")]);
          const res = yield* a.fetch(
            req("GET", "/api/w/1/history/stats?days=30", { headers: { cookie: "mp_session=tok" } }),
          );
          return (JSON.parse(res.text) as Json).llms as Json;
        }),
      );
      expect(got[0].fix.cost_usd).toBe(0.5);
      expect(got[0].fix.runs).toBe(1);
    }),
  );

  it.effect("a job of many agent runs is one cost, over the runs its events told of", () =>
    Effect.gen(function* () {
      const got = yield* llms([
        runRow("review-1", {
          task: "review",
          metered: metered({ amount: 3 }),
          shown: { runs: 4, failed: 1, turns: 40 },
        }),
      ]);
      expect(got[0].review).toEqual({ runs: 4, failed: 1, turns: 40, cost_usd: 3, unpriced: 0 });
    }),
  );

  it.effect("a job counted in tokens has no cost: its runs are unpriced", () =>
    Effect.gen(function* () {
      const got = yield* llms([
        runRow("job-1", {
          metered: metered({ unit: "tokens", amount: 80_000, model: "moonshotai/kimi-k3" }),
        }),
      ]);
      expect(got).toEqual([
        expect.objectContaining({
          model: "moonshotai/kimi-k3",
          fix: { runs: 1, failed: 0, turns: 2, cost_usd: 0, unpriced: 1 },
        }),
      ]);
    }),
  );
});
