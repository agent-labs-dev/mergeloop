// What the queue's state machine keeps between its steps: its timers, each lane's run, its
// sandbox jobs, the GitHub writes it has yet to make, how long a PR's job has been failing, and
// the status comment of each PR. New in the per-repo store: the Rust held all of it in a
// long-lived task's locals. Its values are JSON the queue encodes; the store only keeps them.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { bit, naturals, noNul, option, parseJson, rowFits, stringify } from "./internal.ts";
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
  /** Whether the sandbox took it. */
  readonly started: boolean;
  /** What it reported, as the queue encoded it: `None` until it reports, or fails. */
  readonly result: Option.Option<unknown>;
  readonly finishedAt: Option.Option<number>;
}

export interface OutboxEntry {
  readonly seq: number;
  /** The lane it belongs to; `None` for the repo's. */
  readonly trunk: Option.Option<string>;
  readonly pr: number;
  /** The decision it is part of, with the PR's other writes of it. */
  readonly group: string;
  readonly critical: boolean;
  readonly op: unknown;
  /** How many times it failed. */
  readonly attempts: number;
  /** Not before then. */
  readonly nextAt: number;
}

type JobRow = {
  id: string;
  trunk: string;
  pr: number;
  spec: string;
  started_at: number;
  deadline: number;
  started: number;
  result: string | null;
  finished_at: number | null;
};

type OutboxRow = {
  seq: number;
  trunk: string | null;
  pr: number;
  grp: string;
  critical: number;
  op: string;
  attempts: number;
  next_at: number;
};

/**
 * A write that may go first: no earlier write of its PR and class is left, and a best-effort one
 * waits for its group's critical writes, which make what it says true.
 */
const FIRST_OF_ITS_KIND = `NOT EXISTS (SELECT 1 FROM outbox e
    WHERE e.pr = o.pr AND e.critical = o.critical AND e.seq < o.seq)
  AND (o.critical = 1 OR NOT EXISTS (SELECT 1 FROM outbox e
    WHERE e.grp = o.grp AND e.critical = 1 AND e.seq < o.seq))`;

const outboxEntry = (r: OutboxRow): Effect.Effect<OutboxEntry, StoreError> =>
  Effect.map(parseJson(r.op, "outbox op"), (op) => ({
    seq: r.seq,
    trunk: option(r.trunk),
    pr: r.pr,
    group: r.grp,
    critical: r.critical === 1,
    op,
    attempts: r.attempts,
    nextAt: r.next_at,
  }));

const jobRecord = (row: JobRow): Effect.Effect<JobRecord, StoreError> =>
  Effect.gen(function* () {
    return {
      id: row.id,
      trunk: row.trunk,
      pr: row.pr,
      spec: yield* parseJson(row.spec, "job spec"),
      startedAt: row.started_at,
      deadline: row.deadline,
      started: row.started === 1,
      result:
        row.result === null
          ? Option.none()
          : Option.some(yield* parseJson(row.result, "job result")),
      finishedAt: option(row.finished_at),
    };
  });

export class QueueStore extends Context.Service<
  QueueStore,
  {
    /** Sets the wakeup `key` to `at`, whenever it was set for before. */
    readonly arm: (key: string, at: number) => Effect.Effect<void, StoreError>;
    /** Sets the wakeup `key` to `at`, unless it is set for earlier already. */
    readonly armBy: (key: string, at: number) => Effect.Effect<void, StoreError>;
    readonly disarm: (key: string) => Effect.Effect<void, StoreError>;
    /**
     * Takes the wakeup `key` that a step ran for: deletes it if it is still set for `at`. One
     * set again while the step ran stays.
     */
    readonly consume: (key: string, at: number) => Effect.Effect<void, StoreError>;
    /** Every wakeup, the earliest first, then by key. */
    readonly wakeups: Effect.Effect<ReadonlyArray<Wakeup>, StoreError>;
    /** The earliest wakeup's time. */
    readonly nextWakeup: Effect.Effect<Option.Option<number>, StoreError>;

    /** The run of the lane of `trunk`, as JSON: `None` while the lane runs no job. */
    readonly run: (trunk: string) => Effect.Effect<Option.Option<unknown>, StoreError>;
    /** Returns the run's new version. */
    readonly saveRun: (trunk: string, run: unknown) => Effect.Effect<number, StoreError>;
    readonly deleteRun: (trunk: string) => Effect.Effect<void, StoreError>;
    /** The trunks with a run. */
    readonly runs: Effect.Effect<ReadonlyArray<string>, StoreError>;

    /** Records job `id`, not started yet. With `id` recorded already, records nothing. */
    readonly addJob: (job: {
      readonly id: string;
      readonly trunk: string;
      readonly pr: number;
      readonly spec: unknown;
      readonly startedAt: number;
      readonly deadline: number;
    }) => Effect.Effect<boolean, StoreError>;
    /** The sandbox took job `id`. */
    readonly jobStarted: (id: string) => Effect.Effect<void, StoreError>;
    /**
     * Records what job `id` reported, or why it failed, if it has not finished before: whether it
     * recorded. A result for a job never recorded, or finished already, is dropped.
     */
    readonly finishJob: (
      id: string,
      result: unknown,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    readonly job: (id: string) => Effect.Effect<Option.Option<JobRecord>, StoreError>;
    /** Deletes the jobs that finished before `before`: how many. */
    readonly pruneJobs: (before: number) => Effect.Effect<number, StoreError>;

    /** Appends a GitHub write, to make once the transaction commits. */
    readonly enqueue: (
      write: {
        readonly trunk: Option.Option<string>;
        readonly pr: number;
        readonly group: string;
        readonly critical: boolean;
        readonly op: unknown;
      },
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** Up to `limit` writes left to make, in order, due or not. */
    readonly outbox: (limit: number) => Effect.Effect<ReadonlyArray<OutboxEntry>, StoreError>;
    /**
     * Up to `limit` writes that can be made at `now`, in order: due, and first of their PR's
     * writes of their class; a best-effort write, also after its group's critical writes.
     */
    readonly due: (
      now: number,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<OutboxEntry>, StoreError>;
    /** When the first write that can be made next is due, if any is left. */
    readonly nextWrite: Effect.Effect<Option.Option<number>, StoreError>;
    /** Gives up the writes of `group` after `seq`: how many. */
    readonly abandon: (group: string, seq: number) => Effect.Effect<number, StoreError>;
    /**
     * Whether a critical write is left that a step must see made before it reads GitHub: with
     * `Some(trunk)`, one of that lane's; with `None`, one of the repo's own, which the tick reads.
     * When the earliest of them is due again.
     */
    readonly criticalPending: (
      trunk: Option.Option<string>,
    ) => Effect.Effect<Option.Option<number>, StoreError>;
    /** Whether any critical write is left, of any lane or of the repo. */
    readonly criticalLeft: Effect.Effect<boolean, StoreError>;
    /** The write `seq` is made, or given up. */
    readonly done: (seq: number) => Effect.Effect<void, StoreError>;
    /** The write `seq` failed: once more, not before `nextAt`. */
    readonly retry: (seq: number, nextAt: number) => Effect.Effect<void, StoreError>;

    /** Since when PR `pr`'s job in the lane of `trunk` has failed, if it has. */
    readonly failingSince: (
      trunk: string,
      pr: number,
    ) => Effect.Effect<Option.Option<number>, StoreError>;
    /** PR `pr`'s job failed at `now`: its first failure, unless one is recorded. */
    readonly noteFailing: (
      trunk: string,
      pr: number,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    readonly clearFailing: (trunk: string, pr: number) => Effect.Effect<void, StoreError>;
    /** Deletes the failures first seen before `before`, of jobs long gone: how many. */
    readonly pruneFailing: (before: number) => Effect.Effect<number, StoreError>;

    /** The id of the status comment on PR `pr`, once it exists. */
    readonly stickyComment: (pr: number) => Effect.Effect<Option.Option<number>, StoreError>;
    readonly setStickyComment: (pr: number, id: number) => Effect.Effect<void, StoreError>;
    /**
     * Lets go the status comment ids of the PRs that left the queue before `before` and have not
     * joined it since: how many.
     */
    readonly pruneStickyComments: (before: number) => Effect.Effect<number, StoreError>;

    /** Deletes the label head `label` of PR `pr`. */
    readonly clearLabelHead: (pr: number, label: string) => Effect.Effect<void, StoreError>;
    /** Deletes the label heads under `prefix` of every PR but those of `keep`: how many. */
    readonly pruneLabelHeads: (
      prefix: string,
      keep: ReadonlyArray<number>,
    ) => Effect.Effect<number, StoreError>;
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
            yield* fits("wakeups", { key });
            yield* sql`INSERT INTO wakeups (key, at) VALUES (${key}, ${at})
              ON CONFLICT (key) DO UPDATE SET at = excluded.at`;
          }).pipe(wrap("arm wakeup")),
        armBy: (key, at) =>
          Effect.gen(function* () {
            yield* naturals({ at });
            yield* fits("wakeups", { key });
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

        addJob: (job) =>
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
          }).pipe(wrap("add job")),
        jobStarted: (id) =>
          sql`UPDATE jobs SET started = 1 WHERE id = ${id}`.pipe(Effect.asVoid, wrap("start job")),
        finishJob: (id, result, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const json = yield* stringify(result, "job result");
            yield* fits("jobs", { result: json }, { where: sql`id = ${id}` });
            const rows = yield* sql<{ id: string }>`UPDATE jobs
              SET result = ${json}, finished_at = ${now}
              WHERE id = ${id} AND finished_at IS NULL
              RETURNING id`;
            return rows.length === 1;
          }).pipe(wrap("finish job")),
        job: (id) =>
          sql<JobRow>`SELECT id, trunk, pr, spec, started_at, deadline, started, result, finished_at
            FROM jobs WHERE id = ${id}`.pipe(
            Effect.flatMap((rows) =>
              rows[0] === undefined
                ? Effect.succeedNone
                : Effect.map(jobRecord(rows[0]), Option.some),
            ),
            wrap("read job"),
          ),
        pruneJobs: (before) =>
          sql<{ id: string }>`DELETE FROM jobs WHERE finished_at < ${before} RETURNING id`.pipe(
            Effect.map((rows) => rows.length),
            wrap("prune jobs"),
          ),

        enqueue: (write, now) =>
          Effect.gen(function* () {
            yield* naturals({ now, pr: write.pr });
            const json = yield* stringify(write.op, "outbox op");
            const trunk = Option.getOrNull(write.trunk);
            yield* fits("outbox", { trunk, grp: write.group, op: json });
            yield* sql`INSERT INTO outbox (trunk, pr, grp, critical, op, next_at, at)
              VALUES (${trunk}, ${write.pr}, ${write.group}, ${bit(write.critical)}, ${json},
                ${now}, ${now})`;
          }).pipe(wrap("enqueue write")),
        outbox: (limit) =>
          Effect.gen(function* () {
            yield* naturals({ limit });
            const rows = yield* sql<OutboxRow>`SELECT seq, trunk, pr, grp, critical, op, attempts,
                next_at
              FROM outbox ORDER BY seq LIMIT ${limit}`;
            return yield* Effect.forEach(rows, outboxEntry);
          }).pipe(wrap("read outbox")),
        due: (now, limit) =>
          Effect.gen(function* () {
            yield* naturals({ now, limit });
            const rows = yield* sql<OutboxRow>`SELECT o.seq, o.trunk, o.pr, o.grp, o.critical, o.op,
                o.attempts, o.next_at
              FROM outbox o
              WHERE o.next_at <= ${now} AND ${sql.literal(FIRST_OF_ITS_KIND)}
              ORDER BY o.seq LIMIT ${limit}`;
            return yield* Effect.forEach(rows, outboxEntry);
          }).pipe(wrap("read due writes")),
        nextWrite: sql<{ at: number | null }>`SELECT min(o.next_at) AS at FROM outbox o
          WHERE ${sql.literal(FIRST_OF_ITS_KIND)}`.pipe(
          Effect.map((rows) => option(rows[0]?.at)),
          wrap("read next write"),
        ),
        abandon: (group, seq) =>
          sql<{ seq: number }>`DELETE FROM outbox WHERE grp = ${group} AND seq > ${seq}
            RETURNING seq`.pipe(
            Effect.map((rows) => rows.length),
            wrap("abandon writes"),
          ),
        criticalPending: (trunk) =>
          Option.match(trunk, {
            onNone: () => sql<{ at: number | null }>`SELECT min(next_at) AS at FROM outbox
              WHERE critical = 1 AND trunk IS NULL`,
            onSome: (t) => sql<{ at: number | null }>`SELECT min(next_at) AS at FROM outbox
              WHERE critical = 1 AND trunk = ${t}`,
          }).pipe(
            Effect.map((rows) => option(rows[0]?.at)),
            wrap("read critical writes"),
          ),
        criticalLeft: sql<{ n: number }>`SELECT count(*) AS n FROM outbox WHERE critical = 1`.pipe(
          Effect.map((rows) => (rows[0]?.n ?? 0) > 0),
          wrap("read critical writes"),
        ),
        done: (seq) =>
          sql`DELETE FROM outbox WHERE seq = ${seq}`.pipe(Effect.asVoid, wrap("finish write")),
        retry: (seq, nextAt) =>
          Effect.gen(function* () {
            yield* naturals({ nextAt });
            yield* sql`UPDATE outbox SET attempts = attempts + 1, next_at = ${nextAt}
              WHERE seq = ${seq}`;
          }).pipe(wrap("retry write")),

        failingSince: (trunk, pr) =>
          sql<{ since: number }>`SELECT since FROM job_errors
            WHERE trunk = ${trunk} AND pr = ${pr}`.pipe(
            Effect.map((rows) => option(rows[0]?.since)),
            wrap("read a failing job"),
          ),
        noteFailing: (trunk, pr, now) =>
          Effect.gen(function* () {
            yield* naturals({ pr, now });
            yield* fits("job_errors", { trunk });
            yield* sql`INSERT INTO job_errors (trunk, pr, since) VALUES (${trunk}, ${pr}, ${now})
              ON CONFLICT (trunk, pr) DO NOTHING`;
          }).pipe(wrap("note a failing job")),
        clearFailing: (trunk, pr) =>
          sql`DELETE FROM job_errors WHERE trunk = ${trunk} AND pr = ${pr}`.pipe(
            Effect.asVoid,
            wrap("clear a failing job"),
          ),
        pruneFailing: (before) =>
          sql<{ pr: number }>`DELETE FROM job_errors WHERE since < ${before} RETURNING pr`.pipe(
            Effect.map((rows) => rows.length),
            wrap("prune failing jobs"),
          ),

        stickyComment: (pr) =>
          sql<{ comment_id: number }>`SELECT comment_id FROM sticky_comments
            WHERE pr = ${pr}`.pipe(
            Effect.map((rows) => option(rows[0]?.comment_id)),
            wrap("read sticky comment"),
          ),
        setStickyComment: (pr, id) =>
          Effect.gen(function* () {
            yield* naturals({ pr, id });
            yield* sql`INSERT INTO sticky_comments (pr, comment_id) VALUES (${pr}, ${id})
              ON CONFLICT (pr) DO UPDATE SET comment_id = excluded.comment_id`;
          }).pipe(wrap("save sticky comment")),
        pruneStickyComments: (before) =>
          sql<{ pr: number }>`DELETE FROM sticky_comments WHERE pr IN (
              SELECT x.pr FROM (SELECT pr, max(at) AS left_at FROM exits GROUP BY pr) x
              WHERE x.left_at < ${before}
                AND NOT EXISTS (SELECT 1 FROM events e WHERE e.pr = x.pr
                  AND e.kind = 'enqueued' AND e.at > x.left_at)
            ) RETURNING pr`.pipe(
            Effect.map((rows) => rows.length),
            wrap("prune sticky comments"),
          ),

        clearLabelHead: (pr, label) =>
          sql`DELETE FROM label_heads WHERE pr = ${pr} AND label = ${label}`.pipe(
            Effect.asVoid,
            wrap("clear label head"),
          ),
        pruneLabelHeads: (prefix, keep) =>
          Effect.gen(function* () {
            yield* noNul("label prefix", prefix);
            const rows = yield* sql<{ pr: number }>`DELETE FROM label_heads
              WHERE substr(label, 1, length(${prefix})) = ${prefix}
                AND pr NOT IN (SELECT value FROM json_each(${JSON.stringify(keep)}))
              RETURNING pr`;
            return rows.length;
          }).pipe(wrap("prune label heads")),
      });
    }),
  );
}
