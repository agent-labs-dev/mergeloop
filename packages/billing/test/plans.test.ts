// The gate over the workspace's own store, in-memory SQLite: what it counts is what D1 keeps.
// `node:sqlite` runs one statement at a time, as a D1 primary does: what makes concurrent counts
// exact here and there is that each is one statement, `INSERT OR IGNORE`, on a unique key.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { Batch, Billing, migrate, primaryServices } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import {
  countKey,
  FAIR_USE_JOBS,
  FAIR_USE_WINDOW_MS,
  KEEP_MS,
  PRUNE_BATCH,
  PRUNE_BATCHES,
  ProviderVerdict,
  plansFromWorkspace,
  pruneCounts,
  QueueBilling,
} from "../src/index.ts";

const NOW = 1_793_275_200_000;

const Db = Layer.effectDiscard(migrate).pipe(
  Layer.provideMerge(
    Batch.sqlite.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))),
  ),
);

const Hosted = (notRun: ReadonlySet<string>) =>
  QueueBilling.layer({ publicUrl: "https://mergeloop.test" }).pipe(
    Layer.provide(plansFromWorkspace),
    Layer.provide(
      Layer.succeed(
        ProviderVerdict,
        ProviderVerdict.of({ notRun: (_, k) => Effect.succeed(notRun.has(k)) }),
      ),
    ),
    Layer.provideMerge(primaryServices),
    Layer.provideMerge(Db),
  );

const jobsCounted = (installationId: number) =>
  Effect.flatMap(Billing, (b) => b.fairUseSince(installationId, "job", 0));

describe("the gate over the store", () => {
  it.effect("two repos counting at once lose no count, and a replay adds none", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const q = yield* QueueBilling;
      // Two repos of one workspace, each starting its jobs, each start sent twice.
      const starts = Array.from({ length: 40 }, (_, i) =>
        q.jobStarted(1, false, `repo${i % 2}/job${i}`),
      );
      yield* Effect.all([...starts, ...starts], { concurrency: "unbounded" });
      expect(yield* jobsCounted(1)).toBe(40);
      const b = yield* Billing;
      // Exactly the forty, each once: taking each back finds it, and then none is left.
      for (let i = 0; i < 40; i++)
        expect(yield* b.uncount(1, "job", yield* countKey(`repo${i % 2}/job${i}`))).toBe(true);
      expect(yield* jobsCounted(1)).toBe(0);
    }).pipe(Effect.provide(Hosted(new Set()))),
  );

  it.effect("holds a public repo once its jobs fill the hour, as D1 counts them", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const q = yield* QueueBilling;
      for (let i = 0; i < FAIR_USE_JOBS - 1; i++) yield* q.jobStarted(1, false, `j${i}`);
      expect(yield* q.gate(1, "o", false)).toEqual(Option.none());
      yield* q.jobStarted(1, false, "last");
      expect(Option.map(yield* q.gate(1, "o", false), (h) => h.reason.kind)).toEqual(
        Option.some("fair_use_limit"),
      );
    }).pipe(Effect.provide(Hosted(new Set()))),
  );

  it.effect("reads the subscription the webhook stored, now", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const q = yield* QueueBilling;
      const b = yield* Billing;
      expect(Option.isSome(yield* q.gate(1, "o", true))).toBe(true);
      const sub = {
        customer: "cus",
        id: "sub",
        item: "si",
        quantity: 1,
        trialEnd: Option.none<number>(),
      };
      yield* b.setSubscription(1, { ...sub, status: "past_due" });
      expect(yield* q.gate(1, "o", true)).toEqual(Option.none());
      yield* b.setSubscription(1, { ...sub, status: "paused" });
      expect(Option.isSome(yield* q.gate(1, "o", true))).toBe(true);
    }).pipe(Effect.provide(Hosted(new Set()))),
  );
});

describe("differs from the Rust on purpose", () => {
  it.effect(
    "a run its runner refused to start is taken back, unverified, and never more than was counted (the Rust kept the count of a job its executor did not start)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const q = yield* QueueBilling;
        yield* q.jobStarted(1, false, "kept");
        yield* q.jobStarted(1, false, "refused");
        // The proxy has no record of it: the refusal alone takes it back.
        yield* q.jobRefused(1, false, "refused");
        expect(yield* jobsCounted(1)).toBe(1);
        // Taken back twice, or a key never counted: nothing more.
        yield* q.jobRefused(1, false, "refused");
        yield* q.jobRefused(1, false, "never counted");
        expect(yield* jobsCounted(1)).toBe(1);
        // A private repo's runs count nothing, and take nothing back.
        yield* q.jobRefused(1, true, "kept");
        expect(yield* jobsCounted(1)).toBe(1);
      }).pipe(Effect.provide(Hosted(new Set()))),
  );

  it.effect("a replayed start counts once (the Rust counted each call)", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const q = yield* QueueBilling;
      yield* q.jobStarted(1, false, "job:1");
      yield* q.jobStarted(1, false, "job:1");
      expect(yield* jobsCounted(1)).toBe(1);
    }).pipe(Effect.provide(Hosted(new Set()))),
  );

  it.effect(
    "two jobs started in one instant: only the one not run is taken back (the Rust took back by time)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const q = yield* QueueBilling;
        yield* q.jobStarted(1, false, "ran");
        yield* q.jobStarted(1, false, "refused");
        yield* q.jobEnded(1, false, "refused");
        yield* q.jobEnded(1, false, "refused");
        yield* q.jobEnded(1, false, "ran");
        expect(yield* jobsCounted(1)).toBe(1);
        const b = yield* Billing;
        // The one left is the job that ran: taking back "ran" by key still finds it.
        expect(yield* b.uncount(1, "job", yield* countKey("ran"))).toBe(true);
      }).pipe(Effect.provide(Hosted(new Set(["refused"])))),
  );

  it.effect("a job that says of itself it was not run, but the proxy saw run, still counts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const q = yield* QueueBilling;
      yield* q.jobStarted(1, false, "claims-unavailable");
      yield* q.jobEnded(1, false, "claims-unavailable");
      expect(yield* jobsCounted(1)).toBe(1);
    }).pipe(Effect.provide(Hosted(new Set()))),
  );
});

describe("pruning the counts", () => {
  it("keeps every count a window reads", () => {
    expect(KEEP_MS).toBeGreaterThan(FAIR_USE_WINDOW_MS);
  });

  it.effect("deletes the counts older than a day, and none the gate still reads", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      const q = yield* QueueBilling;
      yield* b.recordFairUse(1, "pr", NOW - KEEP_MS - 1);
      yield* b.countOnce(1, "job", "old", NOW - KEEP_MS - 1);
      yield* b.countOnce(1, "job", "kept", NOW - KEEP_MS);
      for (let i = 0; i < FAIR_USE_JOBS; i++)
        yield* b.countOnce(1, "job", `j${i}`, NOW - FAIR_USE_WINDOW_MS);
      yield* TestClock.setTime(NOW);
      const before = yield* q.gate(1, "o", false);
      expect(yield* pruneCounts).toEqual({ deleted: 2, remaining: 0 });
      expect(yield* b.fairUseSince(1, "job", 0)).toBe(FAIR_USE_JOBS + 1);
      expect(yield* b.fairUseSince(1, "pr", 0)).toBe(0);
      // The hour's answer is the same after a prune as before it.
      expect(yield* q.gate(1, "o", false)).toEqual(before);
      expect(Option.isSome(before)).toBe(true);
    }).pipe(Effect.provide(Hosted(new Set()))),
  );

  it.effect("stops at the first statement that leaves nothing", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      let statements = 0;
      const counted = {
        ...b,
        pruneFairUse: (before: number, limit: number) =>
          Effect.suspend(() => {
            statements++;
            return b.pruneFairUse(before, limit);
          }),
      };
      yield* b.recordFairUse(1, "pr", 0);
      yield* TestClock.setTime(NOW);
      expect(yield* pruneCounts.pipe(Effect.provideService(Billing, counted))).toEqual({
        deleted: 1,
        remaining: 0,
      });
      expect(statements).toBe(1);
    }).pipe(Effect.provide(Hosted(new Set()))),
  );

  it.effect(
    "deletes at most its bound in a run, and says what is left",
    () =>
      Effect.gen(function* () {
        const b = yield* Billing;
        const bound = PRUNE_BATCH * PRUNE_BATCHES;
        for (let i = 0; i < bound + 7; i++) yield* b.recordFairUse(1, "pr", i);
        yield* TestClock.setTime(NOW);
        expect(yield* pruneCounts).toEqual({ deleted: bound, remaining: 7 });
        expect(yield* pruneCounts).toEqual({ deleted: 7, remaining: 0 });
      }).pipe(Effect.provide(Hosted(new Set()))),
    { timeout: 60_000 },
  );
});
