// What the queue's state machine keeps between its steps: its timers, each lane's run, its
// sandbox jobs, the GitHub writes it has yet to make, how long a PR's job has been failing, the
// status comment of each PR, and the PRs it merged a moment ago. New in the per-repo store: the
// Rust held all of it in a long-lived task's locals. Its values are JSON the queue encodes; the
// store only keeps them.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { integers, naturals, option, parseJson, rowFits, stringify } from "./internal.ts";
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
  /**
   * The request its sandbox was asked, by its requester's id, written before the ask was sent:
   * `None` while none may have reached it.
   */
  readonly asked: Option.Option<string>;
}

/** What getting ready knows of a PR's head: `prep_marks`. */
export type PrepMarkKind = "conflict" | "left" | "unavailable" | "since";

export interface PrepMark {
  readonly pr: number;
  readonly kind: PrepMarkKind;
  readonly head: string;
  readonly at: number;
  readonly why: Option.Option<string>;
}

/** What the queue knows of the failed jobs GitHub Actions ran again on a PR's head: `flakes`. */
export type FlakeKind = "refused" | "reran" | "passed";

export interface Flake {
  readonly pr: number;
  readonly head: string;
  readonly kind: FlakeKind;
  readonly at: number;
  /** `reran`: the jobs, as the queue encoded them; `passed`: the note; `refused`: empty. */
  readonly body: string;
}

export interface OutboxEntry {
  readonly seq: number;
  readonly pr: number;
  readonly op: unknown;
  /** How many times it failed. */
  readonly attempts: number;
  /** Not before then. */
  readonly nextAt: number;
  /** A label write's: the time of the commit that decided it. */
  readonly decided: Option.Option<number>;
}

/**
 * Where a PR's label history stood in the read a label write was decided from: how many label
 * events the PR had then. Its events from that index on are later than the write.
 */
export type Baseline = number;

/** A label write of the outbox, made or not: what reads of GitHub may not show yet. */
export interface LabelEffect {
  readonly seq: number;
  readonly pr: number;
  readonly op: unknown;
  /** The time of the commit that decided it: for the record, no rule compares it. */
  readonly decided: number;
  /** Where the PR's label history stood when it was decided. */
  readonly after: Baseline;
  /** When GitHub took it, if it did. */
  readonly delivered: Option.Option<number>;
  /** GitHub refused it for good. */
  readonly refused: boolean;
  /** When a read of GitHub first showed its label changed after `after`. */
  readonly settled: Option.Option<number>;
  /** The event of its own write that settled it, if one did. */
  readonly claimed: Option.Option<string>;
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
  asked: string | null;
};

type OutboxRow = {
  seq: number;
  pr: number;
  op: string;
  attempts: number;
  next_at: number;
  decided: number | null;
};

/** A write still to make: not delivered, nor refused for good, nor settled by a read of GitHub. */
const PENDING = (t: string) =>
  `${t}.delivered IS NULL AND ${t}.refused = 0 AND ${t}.settled IS NULL`;

/** Whether a row is a billing count, not a GitHub write. */
const BILLING = (t: string) => `coalesce(json_extract(${t}.op, '$.op') = 'billing', 0)`;

/**
 * The first write left of its PR: a PR's writes go out in order. A billing count has an order of
 * its own: one waiting for billing never holds back a GitHub write, nor one a count.
 */
const FIRST_OF_ITS_PR = `NOT EXISTS (SELECT 1 FROM outbox e WHERE e.pr = o.pr AND e.seq < o.seq
  AND ${PENDING("e")} AND ${BILLING("e")} = ${BILLING("o")})`;

type LabelEffectRow = {
  seq: number;
  pr: number;
  op: string;
  decided: number;
  delivered: number | null;
  refused: number;
  settled: number | null;
  /** Set on every row whose `decided` is: the table's CHECK. */
  after_count: number;
  claimed: string | null;
};

const labelEffect = (r: LabelEffectRow): Effect.Effect<LabelEffect, StoreError> =>
  Effect.map(parseJson(r.op, "outbox op"), (op) => ({
    seq: r.seq,
    pr: r.pr,
    op,
    decided: r.decided,
    after: r.after_count,
    delivered: option(r.delivered),
    refused: r.refused === 1,
    settled: option(r.settled),
    claimed: option(r.claimed),
  }));

const outboxEntry = (r: OutboxRow): Effect.Effect<OutboxEntry, StoreError> =>
  Effect.map(parseJson(r.op, "outbox op"), (op) => ({
    seq: r.seq,
    pr: r.pr,
    op,
    attempts: r.attempts,
    nextAt: r.next_at,
    decided: option(r.decided),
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
      asked: option(row.asked),
    };
  });

/**
 * The key a fork PR's own failures are counted under, in place of a trunk: one count a PR, on
 * whichever trunk it fails, which only its leaving the queue clears. `:` is in no branch name.
 */
export const FORK_FAILURES = ":fork";

/**
 * The key every job beside the lanes is kept under, in place of a trunk: getting ready's. Its
 * finished rows are results not yet taken, which the jobs' prune leaves.
 */
export const PREP_JOBS = ":prep";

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
    /** The jobs recorded under `trunk`, finished or not, the oldest first. */
    readonly jobsUnder: (trunk: string) => Effect.Effect<ReadonlyArray<JobRecord>, StoreError>;
    /** The jobs recorded of PR `pr`, under any key, finished or not, the oldest first. */
    readonly jobsOfPr: (pr: number) => Effect.Effect<ReadonlyArray<JobRecord>, StoreError>;
    /** Forgets job `id`, finished or not: whether it was recorded. */
    readonly deleteJob: (id: string) => Effect.Effect<boolean, StoreError>;
    /**
     * Moves the deadline of job `id` to `deadline`, if later and the job has not finished: whether
     * it moved.
     */
    readonly extendJob: (id: string, deadline: number) => Effect.Effect<boolean, StoreError>;
    /**
     * Records that job `id`'s sandbox is about to be asked `asked` (a requester's id), or that
     * nothing was sent after all (none), while the job has not finished: whether it was recorded.
     */
    readonly markAsked: (
      id: string,
      asked: string | undefined,
    ) => Effect.Effect<boolean, StoreError>;
    /** The record of queue job `id`'s stack run, as JSON: none before its first write. */
    readonly stackRecord: (id: string) => Effect.Effect<Option.Option<unknown>, StoreError>;
    /**
     * Writes `next` as job `id`'s stack record only while the record is at `version` (0: none
     * yet), in one statement: whether it did. Never over a record another write moved on.
     */
    readonly writeStackRecord: (
      id: string,
      version: number,
      next: { readonly version: number; readonly settled: boolean; readonly record: unknown },
    ) => Effect.Effect<boolean, StoreError>;
    /** The queue jobs whose stack records are not settled. */
    readonly unsettledStacks: Effect.Effect<ReadonlyArray<string>, StoreError>;
    /**
     * Deletes the jobs that finished before `before`: how many. Never one beside the lanes
     * (`PREP_JOBS`): finished, its result is still to be taken, which forgets its row. A stack's
     * run settled goes with its job's row, this one or one forgotten before; one not settled stays.
     */
    readonly pruneJobs: (before: number) => Effect.Effect<number, StoreError>;

    /** Every PR's marks of getting ready, by PR and kind. */
    readonly prepMarks: Effect.Effect<ReadonlyArray<PrepMark>, StoreError>;
    /** Sets PR `pr`'s mark of `kind`, in place of the one it had. */
    readonly setPrepMark: (mark: PrepMark) => Effect.Effect<void, StoreError>;
    /** Forgets PR `pr`'s mark of `kind`: whether it had one. */
    readonly deletePrepMark: (pr: number, kind: PrepMarkKind) => Effect.Effect<boolean, StoreError>;

    /** Every PR's flakes, by PR, head and kind. */
    readonly flakes: Effect.Effect<ReadonlyArray<Flake>, StoreError>;
    /** PR `pr`'s flakes, by head and kind. */
    readonly flakesOf: (pr: number) => Effect.Effect<ReadonlyArray<Flake>, StoreError>;
    /** Sets PR `pr`'s flake of `head` and `kind`, in place of the one it had. */
    readonly setFlake: (flake: Flake) => Effect.Effect<void, StoreError>;
    /** Forgets PR `pr`'s flake of `head` and `kind`. */
    readonly deleteFlake: (
      pr: number,
      head: string,
      kind: FlakeKind,
    ) => Effect.Effect<void, StoreError>;
    /** Forgets what ran again on PR `pr`, and its notes: not its refusals, which are of a head. */
    readonly forgetFlakes: (pr: number) => Effect.Effect<void, StoreError>;

    /**
     * Appends a GitHub write, to make once the transaction commits. A write with a `replaces` key
     * takes the place of its PR's writes of that key that failed and wait to be tried again: a
     * status comment shows only its last, and one GitHub keeps refusing piles up no rows.
     */
    readonly enqueue: (
      write: {
        readonly pr: number;
        readonly op: unknown;
        readonly replaces?: string;
        /**
         * A label write's: the commit's time, for the record, and where its PR's label history
         * stood in the read it was decided from. A label write has both, or it is not stored.
         */
        readonly label?: { readonly decided: number; readonly after: Baseline };
      },
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** Every label write, to make or made, settled or not: what the reads of GitHub compare. */
    readonly labelEffects: Effect.Effect<ReadonlyArray<LabelEffect>, StoreError>;
    /** The label write `seq`, if it is one. */
    readonly labelEffect: (seq: number) => Effect.Effect<Option.Option<LabelEffect>, StoreError>;
    /** Each of `prs`' count of label events at the queue's last read of it, of those it read. */
    readonly labelReads: (
      prs: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyMap<number, Baseline>, StoreError>;
    /** Reads at `at` counted each PR's label events so: a count moves forward only. */
    readonly sawLabels: (
      counts: ReadonlyArray<readonly [pr: number, count: Baseline]>,
      at: number,
    ) => Effect.Effect<void, StoreError>;
    /** Lets go of the counts of PRs no read saw since `before`. */
    readonly pruneLabelReads: (before: number) => Effect.Effect<void, StoreError>;
    /** GitHub took the label write `seq` at `at`: it stays until a read shows it. */
    readonly delivered: (seq: number, at: number) => Effect.Effect<void, StoreError>;
    /** GitHub refused the label write `seq` for good: it stays until a person's change settles it. */
    readonly refused: (seq: number) => Effect.Effect<void, StoreError>;
    /**
     * A read at `at` showed the label writes `seqs`' labels changed after they were decided; with
     * `claimed`, by the event of each one's own write, which no other write of the queue's takes.
     */
    readonly settle: (
      seqs: ReadonlyArray<number>,
      at: number,
      claimed?: ReadonlyMap<number, string>,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Lets go of the label writes settled, or made, before `before`: a read older than that is
     * none the steps make. One refused for good stays until a read settles it.
     */
    readonly pruneLabelWrites: (before: number) => Effect.Effect<void, StoreError>;
    /** Up to `limit` writes left to make, in order, due or not. */
    readonly outbox: (limit: number) => Effect.Effect<ReadonlyArray<OutboxEntry>, StoreError>;
    /** Up to `limit` writes that can be made at `now`: due, and the first left of their PR. */
    readonly due: (
      now: number,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<OutboxEntry>, StoreError>;
    /** When the first write that can be made next is due, if any is left. */
    readonly nextWrite: Effect.Effect<Option.Option<number>, StoreError>;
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
    /** Each PR's failing since, under `trunk`, by PR. */
    readonly failingUnder: (
      trunk: string,
    ) => Effect.Effect<ReadonlyArray<{ readonly pr: number; readonly since: number }>, StoreError>;
    /** What fork PR `pr` has spent of the queue, and for which labelling's time. */
    readonly forkSpent: (
      pr: number,
    ) => Effect.Effect<
      Option.Option<{ readonly labelled: number; readonly spent: number }>,
      StoreError
    >;
    /**
     * Fork PR `pr` spends `n` more (less, for a refund, never below 0). With `labelled`, counted
     * for that labelling: a count of another labelling starts again at `n`. Without, it adds to
     * the count there is, if any.
     */
    readonly spendFork: (
      pr: number,
      labelled: Option.Option<number>,
      n: number,
    ) => Effect.Effect<void, StoreError>;
    /** Forgets each failure noted before `before`, but a fork's (`FORK_FAILURES`). */
    readonly pruneFailing: (before: number) => Effect.Effect<number, StoreError>;

    /** The id of the status comment on PR `pr`, once it exists. */
    readonly stickyComment: (pr: number) => Effect.Effect<Option.Option<number>, StoreError>;
    readonly setStickyComment: (pr: number, id: number) => Effect.Effect<void, StoreError>;
    /**
     * Lets go the status comment ids of the PRs that left the queue before `before` and have not
     * joined it since: how many.
     */
    readonly pruneStickyComments: (before: number) => Effect.Effect<number, StoreError>;

    /** Since when the queue has waited for fork PR `pr`'s pin, if it has. */
    readonly forkWait: (pr: number) => Effect.Effect<Option.Option<number>, StoreError>;
    /** The queue waits for fork PR `pr`'s pin from `since`, unless it waits already. */
    readonly startForkWait: (pr: number, since: number) => Effect.Effect<void, StoreError>;
    readonly endForkWait: (pr: number) => Effect.Effect<void, StoreError>;
    /** Ends the waits of every PR but those of `labeled`: how many. */
    readonly keepForkWaits: (labeled: ReadonlyArray<number>) => Effect.Effect<number, StoreError>;
    /** The queue merged PR `pr`: no read takes it in a lane before `until`. */
    readonly rememberMerged: (pr: number, until: number) => Effect.Effect<void, StoreError>;
    /** The PRs the queue merged that no read takes in at `now`. */
    readonly mergedRecently: (now: number) => Effect.Effect<ReadonlyArray<number>, StoreError>;
    /** Forgets the merges remembered until before `now`: how many. */
    readonly forgetMerged: (now: number) => Effect.Effect<number, StoreError>;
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
          sql<JobRow>`SELECT id, trunk, pr, spec, started_at, deadline, started, result, finished_at, asked
            FROM jobs WHERE id = ${id}`.pipe(
            Effect.flatMap((rows) =>
              rows[0] === undefined
                ? Effect.succeedNone
                : Effect.map(jobRecord(rows[0]), Option.some),
            ),
            wrap("read job"),
          ),
        jobsUnder: (trunk) =>
          sql<JobRow>`SELECT id, trunk, pr, spec, started_at, deadline, started, result, finished_at, asked
            FROM jobs WHERE trunk = ${trunk} ORDER BY started_at, id`.pipe(
            Effect.flatMap((rows) => Effect.forEach(rows, jobRecord)),
            wrap("read jobs"),
          ),
        jobsOfPr: (pr) =>
          sql<JobRow>`SELECT id, trunk, pr, spec, started_at, deadline, started, result, finished_at, asked
            FROM jobs WHERE pr = ${pr} ORDER BY started_at, id`.pipe(
            Effect.flatMap((rows) => Effect.forEach(rows, jobRecord)),
            wrap("read a PR's jobs"),
          ),
        deleteJob: (id) =>
          sql<{ id: string }>`DELETE FROM jobs WHERE id = ${id} RETURNING id`.pipe(
            Effect.map((rows) => rows.length === 1),
            wrap("delete job"),
          ),
        stackRecord: (id) =>
          sql<{ record: string }>`SELECT record FROM stack_records WHERE id = ${id}`.pipe(
            Effect.flatMap((rows) =>
              rows[0] === undefined
                ? Effect.succeedNone
                : Effect.map(parseJson(rows[0].record, "stack record"), Option.some),
            ),
            wrap("read stack record"),
          ),
        writeStackRecord: (id, version, next) =>
          Effect.gen(function* () {
            // A write moves the record on: never to its own version, nor back.
            yield* naturals({ version });
            yield* integers({ "the next version": next.version }, version + 1);
            const json = yield* stringify(next.record, "stack record");
            yield* fits("stack_records", { id, record: json });
            const settled = next.settled ? 1 : 0;
            const rows =
              version === 0
                ? yield* sql<{
                    id: string;
                  }>`INSERT INTO stack_records (id, version, record, settled)
                    VALUES (${id}, ${next.version}, ${json}, ${settled})
                    ON CONFLICT (id) DO NOTHING RETURNING id`
                : yield* sql<{ id: string }>`UPDATE stack_records
                    SET version = ${next.version}, record = ${json}, settled = ${settled}
                    WHERE id = ${id} AND version = ${version} AND version < ${next.version}
                    RETURNING id`;
            return rows.length === 1;
          }).pipe(wrap("write stack record")),
        unsettledStacks: sql<{
          id: string;
        }>`SELECT id FROM stack_records WHERE settled = 0 ORDER BY id`.pipe(
          Effect.map((rows) => rows.map((r) => r.id)),
          wrap("read unsettled stacks"),
        ),
        markAsked: (id, asked) =>
          sql<{ id: string }>`UPDATE jobs SET asked = ${asked ?? null}
            WHERE id = ${id} AND finished_at IS NULL RETURNING id`.pipe(
            Effect.map((rows) => rows.length === 1),
            wrap("mark a job asked"),
          ),
        extendJob: (id, deadline) =>
          Effect.gen(function* () {
            yield* naturals({ deadline });
            const rows = yield* sql<{ id: string }>`UPDATE jobs SET deadline = ${deadline}
              WHERE id = ${id} AND finished_at IS NULL AND deadline < ${deadline}
              RETURNING id`;
            return rows.length === 1;
          }).pipe(wrap("extend job")),
        pruneJobs: (before) =>
          Effect.gen(function* () {
            const rows = yield* sql<{ id: string }>`DELETE FROM jobs
              WHERE finished_at < ${before} AND trunk != ${PREP_JOBS} RETURNING id`;
            // A settled stack run goes with its job's row: pruned now, or dropped before. One not
            // settled is kept, for the sweep.
            yield* sql`DELETE FROM stack_records
              WHERE settled = 1 AND id NOT IN (SELECT id FROM jobs)`;
            return rows.length;
          }).pipe(wrap("prune jobs")),

        prepMarks: sql<{
          pr: number;
          kind: PrepMarkKind;
          head: string;
          at: number;
          why: string | null;
        }>`SELECT pr, kind, head, at, why FROM prep_marks ORDER BY pr, kind`.pipe(
          Effect.map((rows) =>
            rows.map((r) => ({
              pr: r.pr,
              kind: r.kind,
              head: r.head,
              at: r.at,
              why: Option.fromNullishOr(r.why),
            })),
          ),
          wrap("read prep marks"),
        ),
        setPrepMark: (mark) =>
          Effect.gen(function* () {
            yield* naturals({ pr: mark.pr, at: mark.at });
            const why = Option.getOrNull(mark.why);
            yield* fits("prep_marks", { kind: mark.kind, head: mark.head, why });
            yield* sql`INSERT INTO prep_marks (pr, kind, head, at, why)
              VALUES (${mark.pr}, ${mark.kind}, ${mark.head}, ${mark.at}, ${why})
              ON CONFLICT (pr, kind) DO UPDATE
                SET head = excluded.head, at = excluded.at, why = excluded.why`;
          }).pipe(wrap("set prep mark")),
        deletePrepMark: (pr, kind) =>
          sql<{ pr: number }>`DELETE FROM prep_marks WHERE pr = ${pr} AND kind = ${kind}
            RETURNING pr`.pipe(
            Effect.map((rows) => rows.length === 1),
            wrap("delete prep mark"),
          ),

        flakes: sql<Flake>`SELECT pr, head, kind, at, body FROM flakes
          ORDER BY pr, head, kind`.pipe(wrap("read flakes")),
        flakesOf: (pr) =>
          sql<Flake>`SELECT pr, head, kind, at, body FROM flakes WHERE pr = ${pr}
            ORDER BY head, kind`.pipe(wrap("read flakes")),
        setFlake: (flake) =>
          Effect.gen(function* () {
            yield* naturals({ pr: flake.pr, at: flake.at });
            yield* fits("flakes", { head: flake.head, kind: flake.kind, body: flake.body });
            yield* sql`INSERT INTO flakes (pr, head, kind, at, body)
              VALUES (${flake.pr}, ${flake.head}, ${flake.kind}, ${flake.at}, ${flake.body})
              ON CONFLICT (pr, head, kind) DO UPDATE SET at = excluded.at, body = excluded.body`;
          }).pipe(wrap("set flake")),
        deleteFlake: (pr, head, kind) =>
          sql`DELETE FROM flakes WHERE pr = ${pr} AND head = ${head} AND kind = ${kind}`.pipe(
            Effect.asVoid,
            wrap("delete flake"),
          ),
        forgetFlakes: (pr) =>
          sql`DELETE FROM flakes WHERE pr = ${pr} AND kind != 'refused'`.pipe(
            Effect.asVoid,
            wrap("forget flakes"),
          ),

        enqueue: (write, now) =>
          Effect.gen(function* () {
            yield* naturals({ now, pr: write.pr });
            const json = yield* stringify(write.op, "outbox op");
            const replaces = write.replaces ?? null;
            yield* fits("outbox", { op: json, replaces });
            if (replaces !== null) {
              yield* sql`DELETE FROM outbox
                WHERE pr = ${write.pr} AND replaces = ${replaces} AND attempts > 0`;
            }
            const decided = write.label?.decided ?? null;
            const after = write.label?.after ?? null;
            if (after !== null) yield* naturals({ after });
            yield* sql`INSERT INTO outbox (pr, op, replaces, next_at, at, decided, after_count)
              VALUES (${write.pr}, ${json}, ${replaces}, ${now}, ${now}, ${decided}, ${after})`;
          }).pipe(wrap("enqueue write")),
        labelEffects: Effect.gen(function* () {
          const rows = yield* sql<LabelEffectRow>`SELECT seq, pr, op, decided, delivered,
              refused, settled, after_count, claimed
            FROM outbox WHERE decided IS NOT NULL ORDER BY seq`;
          return yield* Effect.forEach(rows, labelEffect);
        }).pipe(wrap("read label writes")),
        labelEffect: (seq) =>
          Effect.gen(function* () {
            const [row] = yield* sql<LabelEffectRow>`SELECT seq, pr, op, decided, delivered,
                refused, settled, after_count, claimed
              FROM outbox WHERE seq = ${seq} AND decided IS NOT NULL`;
            return row === undefined ? Option.none() : Option.some(yield* labelEffect(row));
          }).pipe(wrap("read a label write")),
        labelReads: (prs) =>
          Effect.gen(function* () {
            if (prs.length === 0) return new Map<number, Baseline>();
            const rows = yield* sql<{ pr: number; count: number }>`SELECT pr, count FROM label_reads
              WHERE pr IN (SELECT value FROM json_each(${JSON.stringify(prs)}))`;
            return new Map(rows.map((r) => [r.pr, r.count] as const));
          }).pipe(wrap("read label counts")),
        sawLabels: (counts, at) =>
          Effect.gen(function* () {
            if (counts.length === 0) return;
            yield* naturals({ at });
            for (const [pr, count] of counts) yield* naturals({ pr, count });
            yield* sql`INSERT INTO label_reads (pr, count, at)
              SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ${at}
                FROM json_each(${JSON.stringify(counts)}) WHERE true
              ON CONFLICT (pr) DO UPDATE SET count = max(count, excluded.count), at = excluded.at`;
          }).pipe(wrap("record label counts")),
        pruneLabelReads: (before) =>
          sql`DELETE FROM label_reads WHERE at < ${before}`.pipe(
            Effect.asVoid,
            wrap("prune label counts"),
          ),
        delivered: (seq, at) =>
          sql`UPDATE outbox SET delivered = ${at} WHERE seq = ${seq}`.pipe(
            Effect.asVoid,
            wrap("deliver label write"),
          ),
        refused: (seq) =>
          sql`UPDATE outbox SET refused = 1 WHERE seq = ${seq}`.pipe(
            Effect.asVoid,
            wrap("refuse label write"),
          ),
        // A list of any length is one bound JSON text: a Durable Object takes at most 100.
        settle: (seqs, at, claimed) =>
          Effect.gen(function* () {
            if (seqs.length === 0) return;
            yield* sql`UPDATE outbox SET settled = ${at}
              WHERE seq IN (SELECT value FROM json_each(${JSON.stringify(seqs)}))
                AND settled IS NULL`;
            const claims = [...(claimed ?? [])];
            if (claims.length === 0) return;
            yield* sql`UPDATE outbox SET claimed = (SELECT json_extract(c.value, '$[1]')
                FROM json_each(${JSON.stringify(claims)}) c
                WHERE json_extract(c.value, '$[0]') = outbox.seq)
              WHERE seq IN (SELECT json_extract(value, '$[0]')
                FROM json_each(${JSON.stringify(claims)})) AND claimed IS NULL`;
          }).pipe(wrap("settle label writes")),
        pruneLabelWrites: (before) =>
          sql`DELETE FROM outbox WHERE settled < ${before} OR delivered < ${before}`.pipe(
            Effect.asVoid,
            wrap("prune label writes"),
          ),
        outbox: (limit) =>
          Effect.gen(function* () {
            yield* naturals({ limit });
            const rows = yield* sql<OutboxRow>`SELECT seq, pr, op, attempts, next_at, decided
              FROM outbox o WHERE ${sql.literal(PENDING("o"))} ORDER BY seq LIMIT ${limit}`;
            return yield* Effect.forEach(rows, outboxEntry);
          }).pipe(wrap("read outbox")),
        // By `outbox_due`, in its order: the scan stops at the first rows that qualify.
        due: (now, limit) =>
          Effect.gen(function* () {
            yield* naturals({ now, limit });
            const rows = yield* sql<OutboxRow>`SELECT o.seq, o.pr, o.op, o.attempts, o.next_at,
                o.decided
              FROM outbox o
              WHERE o.next_at <= ${now} AND ${sql.literal(PENDING("o"))}
                AND ${sql.literal(FIRST_OF_ITS_PR)}
              ORDER BY o.next_at, o.seq LIMIT ${limit}`;
            return yield* Effect.forEach(rows, outboxEntry);
          }).pipe(wrap("read due writes")),
        nextWrite: sql<{ at: number }>`SELECT o.next_at AS at FROM outbox o
          WHERE ${sql.literal(PENDING("o"))} AND ${sql.literal(FIRST_OF_ITS_PR)}
          ORDER BY o.next_at, o.seq LIMIT 1`.pipe(
          Effect.map((rows) => option(rows[0]?.at)),
          wrap("read next write"),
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
        forkSpent: (pr) =>
          sql<{ since: number; spent: number }>`SELECT since, spent FROM job_errors
            WHERE trunk = ${FORK_FAILURES} AND pr = ${pr}`.pipe(
            Effect.map((rows) =>
              option(rows[0]).pipe(Option.map((r) => ({ labelled: r.since, spent: r.spent }))),
            ),
            wrap("read a fork's spend"),
          ),
        spendFork: (pr, labelled, n) =>
          Effect.gen(function* () {
            yield* naturals({ pr });
            if (Option.isSome(labelled)) {
              const at = labelled.value;
              yield* sql`INSERT INTO job_errors (trunk, pr, since, spent)
                VALUES (${FORK_FAILURES}, ${pr}, ${at}, ${Math.max(0, n)})
                ON CONFLICT (trunk, pr) DO UPDATE SET
                  spent = CASE WHEN since = excluded.since
                    THEN MAX(0, spent + ${n}) ELSE excluded.spent END,
                  since = excluded.since`;
            } else {
              yield* sql`UPDATE job_errors SET spent = MAX(0, spent + ${n})
                WHERE trunk = ${FORK_FAILURES} AND pr = ${pr}`;
            }
          }).pipe(wrap("count a fork's spend")),
        failingUnder: (trunk) =>
          sql<{ pr: number; since: number }>`SELECT pr, since FROM job_errors
            WHERE trunk = ${trunk} ORDER BY pr`.pipe(
            Effect.map((rows) => rows.map((r) => ({ pr: r.pr, since: r.since }))),
            wrap("read failing jobs"),
          ),
        pruneFailing: (before) =>
          sql<{ pr: number }>`DELETE FROM job_errors WHERE since < ${before}
            AND trunk != ${FORK_FAILURES} RETURNING pr`.pipe(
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
        // A PR left when its last exit left from its last `enqueued` event, by `seq`, as
        // `hasLeft` reads it: times can tie. Each PR with an id is looked up by its indexes.
        pruneStickyComments: (before) =>
          sql<{ pr: number }>`DELETE FROM sticky_comments WHERE pr IN (
              SELECT s.pr FROM sticky_comments s
              JOIN exits x ON x.seq = (SELECT max(seq) FROM exits WHERE pr = s.pr)
              WHERE x.at < ${before}
                AND x.joined_seq IS (SELECT max(seq) FROM events
                  WHERE pr = s.pr AND kind = 'enqueued')
            ) RETURNING pr`.pipe(
            Effect.map((rows) => rows.length),
            wrap("prune sticky comments"),
          ),

        forkWait: (pr) =>
          sql<{ since: number }>`SELECT since FROM fork_waits WHERE pr = ${pr}`.pipe(
            Effect.map((rows) => option(rows[0]?.since)),
            wrap("read a fork's wait"),
          ),
        startForkWait: (pr, since) =>
          Effect.gen(function* () {
            yield* naturals({ pr, since });
            yield* sql`INSERT INTO fork_waits (pr, since) VALUES (${pr}, ${since})
              ON CONFLICT (pr) DO NOTHING`;
          }).pipe(wrap("start a fork's wait")),
        endForkWait: (pr) =>
          sql`DELETE FROM fork_waits WHERE pr = ${pr}`.pipe(
            Effect.asVoid,
            wrap("end a fork's wait"),
          ),
        keepForkWaits: (labeled) =>
          sql<{ pr: number }>`DELETE FROM fork_waits
            WHERE pr NOT IN (SELECT value FROM json_each(${JSON.stringify(labeled)}))
            RETURNING pr`.pipe(
            Effect.map((rows) => rows.length),
            wrap("keep the labeled forks' waits"),
          ),
        rememberMerged: (pr, until) =>
          Effect.gen(function* () {
            yield* naturals({ pr, until });
            yield* sql`INSERT INTO merged_recently (pr, until) VALUES (${pr}, ${until})
              ON CONFLICT (pr) DO UPDATE SET until = max(merged_recently.until, excluded.until)`;
          }).pipe(wrap("remember a merge")),
        mergedRecently: (now) =>
          sql<{ pr: number }>`SELECT pr FROM merged_recently WHERE until > ${now} ORDER BY pr`.pipe(
            Effect.map((rows) => rows.map((r) => r.pr)),
            wrap("read recent merges"),
          ),
        forgetMerged: (now) =>
          sql<{ pr: number }>`DELETE FROM merged_recently WHERE until <= ${now} RETURNING pr`.pipe(
            Effect.map((rows) => rows.length),
            wrap("forget recent merges"),
          ),
      });
    }),
  );
}
