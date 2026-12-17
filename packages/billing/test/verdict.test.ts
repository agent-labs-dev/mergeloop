// Whether the provider would not run a job, from the history's record of the job's calls: the
// proxy's meter, as the job's requester wrote it once the result was delivered. No row yet, a row
// that says not run, a row that says run; and the gate's refund on each.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type Metered, RepoName } from "@mergeloop/core";
import {
  Batch,
  Billing,
  migrate,
  Projection,
  primaryServices,
  type RunRow,
  Workspaces,
} from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { ProviderVerdict, plansFromWorkspace, QueueBilling } from "../src/index.ts";

const NOW = 1_793_275_200_000;

const Db = Layer.effectDiscard(migrate).pipe(
  Layer.provideMerge(
    Batch.sqlite.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))),
  ),
);

const Stores = Layer.provideMerge(primaryServices, Db);
const Verdict = ProviderVerdict.recorded.pipe(Layer.provideMerge(Stores));
const Gate = QueueBilling.layer({ publicUrl: "https://mergeloop.test" }).pipe(
  Layer.provide(plansFromWorkspace),
  Layer.provideMerge(Verdict),
);

const metered = (refusals: number, responses: number): Metered.Summary => ({
  unit: "usd",
  amount: 0.1,
  tokens: { input: 1, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 1 },
  model: "m",
  refusals,
  responses,
  cut: 0,
});

const run = (
  jobKey: string,
  refusals: number,
  responses: number,
  o: { readonly attempt?: number; readonly installationId?: number } = {},
): RunRow => ({
  _tag: "Run",
  installationId: o.installationId ?? 1,
  repoId: 1,
  jobKey,
  attempt: o.attempt ?? 1,
  pr: 1,
  at: NOW,
  task: "fix",
  effort: Option.none(),
  metered: metered(refusals, responses),
  shown: { runs: 1, failed: 0, turns: 1 },
});

/** The requester's write of each job's runs, over repo 1 of each installation. */
const written = (...rows: ReadonlyArray<RunRow>) =>
  Effect.gen(function* () {
    const w = yield* Workspaces;
    for (const i of new Set(rows.map((r) => r.installationId)))
      yield* w.setHasConfig(
        i,
        { repoId: 1, name: Option.getOrThrow(RepoName.parse("o/a")) },
        true,
        NOW,
      );
    const applied = yield* (yield* Projection).apply(rows);
    expect(applied.refused).toEqual([]);
  });

const notRun = (jobKey: string, installationId = 1) =>
  Effect.flatMap(ProviderVerdict, (v) => v.notRun(installationId, jobKey));

describe("the provider's verdict on a job, from the record", () => {
  it.effect("no row yet: it ran, as a job with no record always has", () =>
    Effect.gen(function* () {
      expect(yield* notRun("job-1")).toBe(false);
    }).pipe(Effect.provide(Verdict)),
  );

  it.effect("a row that says not run: refused, and no model answered", () =>
    Effect.gen(function* () {
      yield* written(run("job-1", 2, 0));
      expect(yield* notRun("job-1")).toBe(true);
    }).pipe(Effect.provide(Verdict)),
  );

  it.effect("a row that says run: a model answered, refused or not", () =>
    Effect.gen(function* () {
      yield* written(run("job-1", 3, 1), run("job-2", 0, 0), run("job-3", 0, 4));
      expect(yield* notRun("job-1")).toBe(false);
      expect(yield* notRun("job-2")).toBe(false);
      expect(yield* notRun("job-3")).toBe(false);
    }).pipe(Effect.provide(Verdict)),
  );

  it.effect("over every attempt written: one answered attempt means the job ran", () =>
    Effect.gen(function* () {
      yield* written(run("job-1", 1, 0), run("job-1", 0, 2, { attempt: 2 }));
      expect(yield* notRun("job-1")).toBe(false);
    }).pipe(Effect.provide(Verdict)),
  );

  it.effect("only the installation's own record: another's job of the same key is none", () =>
    Effect.gen(function* () {
      yield* written(run("job-1", 1, 0, { installationId: 2 }));
      expect(yield* notRun("job-1", 1)).toBe(false);
      expect(yield* notRun("job-1", 2)).toBe(true);
    }).pipe(Effect.provide(Verdict)),
  );
});

describe("the gate's refund, from the record", () => {
  const counted = Effect.flatMap(Billing, (b) => b.fairUseSince(1, "job", 0));

  it.effect("a job the record says was not run is taken back as it ends", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const q = yield* QueueBilling;
      yield* q.jobStarted(1, false, "job-1");
      expect(yield* counted).toBe(1);
      yield* written(run("job-1", 1, 0));
      yield* q.jobEnded(1, false, "job-1");
      expect(yield* counted).toBe(0);
    }).pipe(Effect.provide(Gate)),
  );

  it.effect("a job that ended before its record was written stays counted", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const q = yield* QueueBilling;
      yield* q.jobStarted(1, false, "job-1");
      yield* q.jobEnded(1, false, "job-1");
      yield* written(run("job-1", 1, 0));
      expect(yield* counted).toBe(1);
    }).pipe(Effect.provide(Gate)),
  );

  it.effect("a job the record says ran stays counted", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const q = yield* QueueBilling;
      yield* q.jobStarted(1, false, "job-1");
      yield* written(run("job-1", 0, 1));
      yield* q.jobEnded(1, false, "job-1");
      expect(yield* counted).toBe(1);
    }).pipe(Effect.provide(Gate)),
  );
});
