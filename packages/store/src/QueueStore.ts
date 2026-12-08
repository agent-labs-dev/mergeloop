// What the queue's state machine keeps between its steps: its timers, each lane's run, its
// sandbox jobs, the GitHub writes it has yet to make, and how long a PR's job has been failing.
// New in the per-repo store: the Rust held all of it in a long-lived task's locals. Its values
// are JSON the queue encodes; the store only keeps them.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { naturals, option, parseJson, rowFits, stringify } from "./internal.ts";
import { type StoreError, wrap } from "./StoreError.ts";

export interface Wakeup {
  readonly key: string;
  /** Unix milliseconds. */
  readonly at: number;
}

export interface JobRecord {
  readonly id: string;
  readonly trunk: string;
  readonly pr: number;
  /** What the job was asked to do, as the queue encoded it. */
  readonly spec: unknown;
  readonly startedAt: number;
  readonly deadline: number;
  /** What it reported, as the queue encoded it: `None` until it reports. */
  readonly result: Option.Option<unknown>;
}

export interface OutboxEntry {
  readonly seq: number;
  readonly op: unknown;
}

type JobRow = {
  id: string;
  trunk: string;
  pr: number;
  spec: string;
  started_at: number;
  deadline: number;
  result: string | null;
};

const jobRecord = (row: JobRow): Effect.Effect<JobRecord, StoreError> =>
  Effect.gen(function* () {
    return {
      id: row.id,
      trunk: row.trunk,
      pr: row.pr,
      spec: yield* parseJson(row.spec, "job spec"),
      startedAt: row.started_at,
      deadline: row.deadline,
      result:
        row.result === null
          ? Option.none()
          : Option.some(yield* parseJson(row.result, "job result")),
    };
  });

export class QueueStore extends Context.Service<
  QueueStore,
  {
    /** Sets the wakeup `key` to `at`, whenever it was set for before. */
    readonly arm: (key: string, at: number) => Effect.Effect<void, StoreError>;
    /**
     * Sets the wakeup `key` to `at`, unless it is set for earlier already: what an entry point
     * other than a step does, as a webhook, so it never puts off what a step set.
     */
    readonly armBy: (key: string, at: number) => Effect.Effect<void, StoreError>;
    readonly disarm: (key: string) => Effect.Effect<void, StoreError>;
    /**
     * Takes the wakeup `key` that a step ran for: deletes it if it is still set for `at`. One
     * set again while the step ran, as by a webhook, stays.
     */
    readonly consume: (key: string, at: number) => Effect.Effect<void, StoreError>;
    /** Every wakeup, the earliest first, then by key. */
    readonly wakeups: Effect.Effect<ReadonlyArray<Wakeup>, StoreError>;
    /** The earliest wakeup's time: where the object's alarm goes. */
    readonly nextWakeup: Effect.Effect<Option.Option<number>, StoreError>;

    /** The run of the lane of `trunk`, as JSON: `None` while the lane runs no job. */
    readonly run: (trunk: string) => Effect.Effect<Option.Option<unknown>, StoreError>;
    /** Returns the run's new version. */
    readonly saveRun: (trunk: string, run: unknown) => Effect.Effect<number, StoreError>;
    readonly deleteRun: (trunk: string) => Effect.Effect<void, StoreError>;
    /** The trunks with a run. */
    readonly runs: Effect.Effect<ReadonlyArray<string>, StoreError>;

    /**
     * Records that job `id` starts. With `id` recorded already, records nothing: whether it
     * recorded.
     */
    readonly startJob: (job: {
      readonly id: string;
      readonly trunk: string;
      readonly pr: number;
      readonly spec: unknown;
      readonly startedAt: number;
      readonly deadline: number;
    }) => Effect.Effect<boolean, StoreError>;
    /**
     * Records what job `id` reported, if it has not reported before: whether it recorded. A
     * result for a job never started, or reported already, is dropped.
     */
    readonly finishJob: (
      id: string,
      result: unknown,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    readonly job: (id: string) => Effect.Effect<Option.Option<JobRecord>, StoreError>;

    /** Appends a GitHub write to make once the transaction commits. */
    readonly enqueue: (op: unknown, now: number) => Effect.Effect<void, StoreError>;
    /** The writes to make, in order. */
    readonly outbox: Effect.Effect<ReadonlyArray<OutboxEntry>, StoreError>;
    /** The write `seq` is made. */
    readonly done: (seq: number) => Effect.Effect<void, StoreError>;

    /** Since when PR `pr`'s job in the lane of `trunk` has failed: `now` on its first failure. */
    readonly failing: (trunk: string, pr: number, now: number) => Effect.Effect<number, StoreError>;
    readonly clearFailing: (trunk: string, pr: number) => Effect.Effect<void, StoreError>;
  }
>()("@mergeloop/store/QueueStore") {
  static readonly layer = Layer.effect(
    QueueStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fits = rowFits(sql);

      return QueueStore.of({
        arm: (key, at) =>
          Effect.gen(function* () {
            yield* naturals({ at });
            yield* sql`INSERT INTO wakeups (key, at) VALUES (${key}, ${at})
              ON CONFLICT (key) DO UPDATE SET at = excluded.at`;
          }).pipe(wrap("arm wakeup")),
        armBy: (key, at) =>
          Effect.gen(function* () {
            yield* naturals({ at });
            yield* sql`INSERT INTO wakeups (key, at) VALUES (${key}, ${at})
              ON CONFLICT (key) DO UPDATE SET at = min(wakeups.at, excluded.at)`;
          }).pipe(wrap("arm wakeup")),
        disarm: (key) =>
          sql`DELETE FROM wakeups WHERE key = ${key}`.pipe(Effect.asVoid, wrap("disarm wakeup")),
        consume: (key, at) =>
          sql`DELETE FROM wakeups WHERE key = ${key} AND at = ${at}`.pipe(
            Effect.asVoid,
            wrap("consume wakeup"),
          ),
        wakeups: sql<Wakeup>`SELECT key, at FROM wakeups ORDER BY at, key`.pipe(
          Effect.map((rows) => rows.map((r) => ({ key: r.key, at: r.at }))),
          wrap("read wakeups"),
        ),
        nextWakeup: sql<{ at: number | null }>`SELECT min(at) AS at FROM wakeups`.pipe(
          Effect.map((rows) => option(rows[0]?.at)),
          wrap("read next wakeup"),
        ),

        run: (trunk) =>
          sql<{ run: string }>`SELECT run FROM lane_runs WHERE trunk = ${trunk}`.pipe(
            Effect.flatMap((rows) =>
              rows[0] === undefined
                ? Effect.succeedNone
                : Effect.map(parseJson(rows[0].run, "lane run"), Option.some),
            ),
            wrap("load lane run"),
          ),
        saveRun: (trunk, run) =>
          Effect.gen(function* () {
            const json = yield* stringify(run, "lane run");
            yield* fits("lane_runs", { trunk, run: json });
            const rows = yield* sql<{ version: number }>`INSERT INTO lane_runs (trunk, run)
              VALUES (${trunk}, ${json})
              ON CONFLICT (trunk) DO UPDATE SET run = excluded.run, version = lane_runs.version + 1
              RETURNING version`;
            return rows[0]?.version ?? 0;
          }).pipe(wrap("save lane run")),
        deleteRun: (trunk) =>
          sql`DELETE FROM lane_runs WHERE trunk = ${trunk}`.pipe(
            Effect.asVoid,
            wrap("delete lane run"),
          ),
        runs: sql<{ trunk: string }>`SELECT trunk FROM lane_runs ORDER BY trunk`.pipe(
          Effect.map((rows) => rows.map((r) => r.trunk)),
          wrap("read lane runs"),
        ),

        startJob: (job) =>
          Effect.gen(function* () {
            yield* naturals({ pr: job.pr, startedAt: job.startedAt, deadline: job.deadline });
            const spec = yield* stringify(job.spec, "job spec");
            yield* fits("jobs", { id: job.id, trunk: job.trunk, spec });
            const rows = yield* sql<{ id: string }>`INSERT INTO jobs
                (id, trunk, pr, spec, started_at, deadline)
              VALUES (${job.id}, ${job.trunk}, ${job.pr}, ${spec}, ${job.startedAt}, ${job.deadline})
              ON CONFLICT (id) DO NOTHING
              RETURNING id`;
            return rows.length === 1;
          }).pipe(wrap("start job")),
        finishJob: (id, result, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const json = yield* stringify(result, "job result");
            yield* fits("jobs", { result: json }, { where: sql`id = ${id}` });
            const rows = yield* sql<{ id: string }>`UPDATE jobs
              SET result = ${json}, finished_at = ${now}
              WHERE id = ${id} AND result IS NULL
              RETURNING id`;
            return rows.length === 1;
          }).pipe(wrap("finish job")),
        job: (id) =>
          sql<JobRow>`SELECT id, trunk, pr, spec, started_at, deadline, result
            FROM jobs WHERE id = ${id}`.pipe(
            Effect.flatMap((rows) =>
              rows[0] === undefined
                ? Effect.succeedNone
                : Effect.map(jobRecord(rows[0]), Option.some),
            ),
            wrap("read job"),
          ),

        enqueue: (op, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const json = yield* stringify(op, "outbox op");
            yield* fits("outbox", { op: json });
            yield* sql`INSERT INTO outbox (op, at) VALUES (${json}, ${now})`;
          }).pipe(wrap("enqueue write")),
        outbox: sql<{ seq: number; op: string }>`SELECT seq, op FROM outbox ORDER BY seq`.pipe(
          Effect.flatMap((rows) =>
            Effect.forEach(rows, (r) =>
              Effect.map(parseJson(r.op, "outbox op"), (op) => ({ seq: r.seq, op })),
            ),
          ),
          wrap("read outbox"),
        ),
        done: (seq) =>
          sql`DELETE FROM outbox WHERE seq = ${seq}`.pipe(Effect.asVoid, wrap("finish write")),

        failing: (trunk, pr, now) =>
          Effect.gen(function* () {
            yield* naturals({ pr, now });
            yield* sql`INSERT INTO job_errors (trunk, pr, since) VALUES (${trunk}, ${pr}, ${now})
              ON CONFLICT (trunk, pr) DO NOTHING`;
            const rows = yield* sql<{ since: number }>`SELECT since FROM job_errors
              WHERE trunk = ${trunk} AND pr = ${pr}`;
            return rows[0]?.since ?? now;
          }).pipe(wrap("note a failing job")),
        clearFailing: (trunk, pr) =>
          sql`DELETE FROM job_errors WHERE trunk = ${trunk} AND pr = ${pr}`.pipe(
            Effect.asVoid,
            wrap("clear a failing job"),
          ),
      });
    }),
  );
}
