// One repo's queue state: its lanes, its log, the times its PRs left, and fork PRs' label heads.
// Ported from the lane, event, exit and label-head methods of `Store` in
// `crates/store/src/lib.rs`, restricted to the repo whose database this is.
import { Lane, type PrNumber, Steps } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  DAY_MS,
  decodeJson,
  encodeJson,
  integers,
  iso,
  naturals,
  nullable,
  option,
  rowFits,
} from "./internal.ts";
import { type StoreError, transaction, wrap } from "./StoreError.ts";

export interface EventRecord {
  readonly pr: PrNumber;
  /** RFC 3339 in UTC, to the millisecond. */
  readonly at: string;
  readonly kind: string;
  readonly message: string;
}

/** A time a PR left the queue: how, and the PR as it was then. */
export interface ExitRecord {
  /** Newer exits have higher ids: the cursor for the next page. */
  readonly id: number;
  readonly trunk: string;
  readonly pr: PrNumber;
  /** The event kind it left with: `merged`, `ejected`, `dequeued` or `cancelled`. */
  readonly outcome: string;
  /** The merge commit, or why. */
  readonly detail: string;
  readonly summary: Lane.PrSummary;
  /** `None` for a PR ejected before it joined, such as one from a fork. */
  readonly enqueuedAt: Option.Option<string>;
  /** `None` with `enqueuedAt`. */
  readonly steps: Option.Option<Steps.StepTimes>;
  /** The PR head the queue judged when it ejected the PR. `None` for other exits. */
  readonly head: Option.Option<string>;
  readonly at: string;
}

/** Which of the repo's exits to list, the newest first: Rust's `ExitQuery` for one repo. */
export interface ExitQuery {
  /** Outcomes to keep. Empty keeps all. */
  readonly outcomes: ReadonlyArray<string>;
  /** Only exits from the last `days`. `None` takes them all. */
  readonly days: Option.Option<number>;
  /** Only exits older than this id: the page after the one that ended with it. */
  readonly before: Option.Option<number>;
  readonly limit: number;
  readonly pr: Option.Option<PrNumber>;
  /** A GitHub login. `None` for every author. */
  readonly author: Option.Option<string>;
}

export interface SavedLane {
  readonly trunk: string;
  readonly lane: Lane.Lane;
  /** How many times the lane was saved. */
  readonly version: number;
}

type ExitRow = {
  seq: number;
  trunk: string;
  pr: number;
  outcome: string;
  detail: string;
  summary: string;
  enqueued_at: number | null;
  steps: string | null;
  head: string | null;
  at: number;
};

type EventRow = { pr: number; at: number; kind: string; message: string };

const decodeLane = decodeJson(Lane.Lane, "lane");
const encodeLane = encodeJson(Lane.Lane, "lane");
const decodeSummary = decodeJson(Lane.PrSummary, "PR summary");
const encodeSummary = encodeJson(Lane.PrSummary, "PR summary");
const decodeSteps = decodeJson(Steps.StepTimes, "step times");

const exitRecord = (row: ExitRow): Effect.Effect<ExitRecord, StoreError> =>
  Effect.gen(function* () {
    const steps = row.steps === null ? Option.none() : Option.some(yield* decodeSteps(row.steps));
    return {
      id: row.seq,
      trunk: row.trunk,
      pr: row.pr,
      outcome: row.outcome,
      detail: row.detail,
      summary: yield* decodeSummary(row.summary),
      enqueuedAt: Option.map(option(row.enqueued_at), iso),
      steps,
      head: option(row.head),
      at: iso(row.at),
    };
  });

export class RepoStore extends Context.Service<
  RepoStore,
  {
    /**
     * Runs `self` in one transaction: all its writes, or none. Nests as a savepoint. On a Durable
     * Object it closes the object's input gate: never await network I/O inside one.
     */
    readonly transaction: <A, E, R>(
      self: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | StoreError, R>;
    /** Runs `effect` once the outermost transaction commits; at once outside one. */
    readonly afterCommit: <R>(
      effect: Effect.Effect<void, never, R>,
    ) => Effect.Effect<void, never, R>;

    readonly meta: (key: string) => Effect.Effect<Option.Option<string>, StoreError>;
    readonly setMeta: (key: string, value: string) => Effect.Effect<void, StoreError>;

    /** The trunk's lane; an empty one before it was saved. */
    readonly loadLane: (trunk: string) => Effect.Effect<Lane.Lane, StoreError>;
    /** Returns the lane's new version. */
    readonly saveLane: (trunk: string, lane: Lane.Lane) => Effect.Effect<number, StoreError>;
    /** The repo's lanes, one per trunk, by trunk: Rust's `repo_lanes`. */
    readonly lanes: Effect.Effect<ReadonlyArray<SavedLane>, StoreError>;
    readonly deleteLane: (trunk: string) => Effect.Effect<void, StoreError>;

    /**
     * Appends to the log. With an `effectKey` already recorded, records nothing: whether it
     * recorded.
     */
    readonly record: (
      pr: PrNumber,
      kind: string,
      message: string,
      now: number,
      effectKey?: string,
    ) => Effect.Effect<boolean, StoreError>;
    /** The newest events first, of one PR or all. */
    readonly events: (
      pr: Option.Option<PrNumber>,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<EventRecord>, StoreError>;
    /** When the PR last joined the queue: its newest `enqueued` event. */
    readonly lastEnqueued: (pr: PrNumber) => Effect.Effect<Option.Option<string>, StoreError>;
    /**
     * The newest `enqueued` event of any of `prs`, by its `seq`: which enqueue it was. A `seq` is
     * handed out once (`AUTOINCREMENT`) and the repo's events are never deleted, so it names that
     * enqueue for good, whatever the clock said.
     */
    readonly lastEnqueue: (
      prs: ReadonlyArray<PrNumber>,
    ) => Effect.Effect<Option.Option<number>, StoreError>;
    /**
     * A PR left the queue. Its time in the queue runs from its last `enqueued` event. Returns
     * where that time went: none for a PR that left before it joined. `head` is the PR head an
     * ejection judged.
     */
    readonly recordExit: (
      trunk: string,
      pr: PrNumber,
      outcome: string,
      detail: string,
      head: Option.Option<string>,
      summary: Lane.PrSummary,
      now: number,
    ) => Effect.Effect<Option.Option<Steps.StepTimes>, StoreError>;
    /**
     * Whether the PR left the queue since it last joined: its exit is recorded. `false` for a
     * PR that never joined.
     */
    readonly hasLeft: (pr: PrNumber) => Effect.Effect<boolean, StoreError>;
    /** The PR's standing enqueue: its newest `enqueued` event's seq. None if it never joined. */
    readonly enqueueSeq: (pr: PrNumber) => Effect.Effect<Option.Option<number>, StoreError>;
    /** Whether the PR's enqueue `seq` has its exit recorded. */
    readonly enqueueEnded: (pr: PrNumber, seq: number) => Effect.Effect<boolean, StoreError>;
    readonly exits: (
      query: ExitQuery,
      now: number,
    ) => Effect.Effect<ReadonlyArray<ExitRecord>, StoreError>;
    /** Each PR's last exit, of those that left, by PR. */
    readonly lastExits: (
      prs: ReadonlyArray<PrNumber>,
    ) => Effect.Effect<ReadonlyArray<ExitRecord>, StoreError>;

    /**
     * A fork PR's head when `label` went on it, as the `labeled` webhook told, and when GitHub
     * says that labelling was (none for a retry mark, which shares the table under its own label,
     * and for a head saved without its time, which is no labelling):
     * what the queue merges, if it merges it, and cannot read back from GitHub, so nothing else
     * evicts it; one row per PR and label. The queue orders deliveries by the labelling's time.
     */
    readonly setLabelHead: (
      pr: PrNumber,
      label: string,
      headSha: string,
      labelledAt?: number,
    ) => Effect.Effect<void, StoreError>;
    /** PR `pr`'s head under `label`, and when that labelling was. */
    readonly labelling: (
      pr: PrNumber,
      label: string,
    ) => Effect.Effect<
      Option.Option<{ readonly head: string; readonly at: Option.Option<number> }>,
      StoreError
    >;
    readonly labelHead: (
      pr: PrNumber,
      label: string,
    ) => Effect.Effect<Option.Option<string>, StoreError>;
    /** Forgets every PR's head under `label`. */
    readonly clearLabel: (label: string) => Effect.Effect<void, StoreError>;
    /** Forgets PR `pr`'s head under `label`. */
    readonly clearLabelHead: (pr: PrNumber, label: string) => Effect.Effect<void, StoreError>;
    /** Every label head, retry marks too, and when its labelling was, by PR. */
    readonly labelRows: Effect.Effect<
      ReadonlyArray<{
        readonly pr: PrNumber;
        readonly label: string;
        readonly head: string;
        readonly at: Option.Option<number>;
      }>,
      StoreError
    >;
  }
>()("@mergeloop/store/RepoStore") {
  static readonly layer = Layer.effect(
    RepoStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fits = rowFits(sql);
      /** A write and its size check, with nothing between. */
      const checked = <A, E, R>(
        check: Effect.Effect<void, StoreError | SqlError>,
        write: Effect.Effect<A, E, R>,
      ) => sql.withTransaction(Effect.andThen(check, write));

      return RepoStore.of({
        transaction: transaction(sql),
        afterCommit: sql.afterCommit,

        meta: (key) =>
          sql<{ value: string }>`SELECT value FROM meta WHERE key = ${key}`.pipe(
            Effect.map((rows) => option(rows[0]?.value)),
            wrap("read meta"),
          ),
        setMeta: (key, value) =>
          Effect.gen(function* () {
            yield* fits("meta", { key, value });
            yield* sql`INSERT INTO meta (key, value) VALUES (${key}, ${value})
              ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
          }).pipe(wrap("save meta")),

        loadLane: (trunk) =>
          sql<{ lane: string }>`SELECT lane FROM lanes WHERE trunk = ${trunk}`.pipe(
            Effect.flatMap((rows) =>
              rows[0] === undefined ? Effect.succeed(Lane.emptyLane) : decodeLane(rows[0].lane),
            ),
            wrap("load lane"),
          ),
        saveLane: (trunk, lane) =>
          Effect.gen(function* () {
            const json = yield* encodeLane(lane);
            const rows = yield* checked(
              fits("lanes", { trunk, lane: json }, { where: sql`trunk = ${trunk}` }),
              sql<{ version: number }>`INSERT INTO lanes (trunk, lane)
                VALUES (${trunk}, ${json})
                ON CONFLICT (trunk) DO UPDATE SET lane = excluded.lane, version = lanes.version + 1
                RETURNING version`,
            );
            return rows[0]?.version ?? 0;
          }).pipe(wrap("save lane")),
        // By code point, BINARY collation: a choice, not parity with Postgres's locale collation.
        lanes: sql<{
          trunk: string;
          lane: string;
          version: number;
        }>`SELECT trunk, lane, version FROM lanes ORDER BY trunk`.pipe(
          Effect.flatMap((rows) =>
            Effect.forEach(rows, (row) =>
              Effect.map(decodeLane(row.lane), (lane) => ({
                trunk: row.trunk,
                lane,
                version: row.version,
              })),
            ),
          ),
          wrap("load lanes"),
        ),
        deleteLane: (trunk) =>
          sql`DELETE FROM lanes WHERE trunk = ${trunk}`.pipe(Effect.asVoid, wrap("delete lane")),

        record: (pr, kind, message, now, effectKey) =>
          Effect.gen(function* () {
            yield* naturals({ pr, now });
            yield* fits("events", { pr, at: now, kind, message, effect_key: effectKey ?? null });
            const rows = yield* sql<{ seq: number }>`INSERT INTO events
                (pr, at, kind, message, effect_key)
              VALUES (${pr}, ${now}, ${kind}, ${message}, ${effectKey ?? null})
              ON CONFLICT (effect_key) DO NOTHING
              RETURNING seq`;
            return rows.length === 1;
          }).pipe(wrap("record event")),
        events: (pr, limit) =>
          Effect.gen(function* () {
            yield* naturals({ limit });
            // Two statements: `? IS NULL OR pr = ?` would keep SQLite off `events_by_pr`.
            const rows = yield* Option.match(pr, {
              onNone: () =>
                sql<EventRow>`SELECT pr, at, kind, message FROM events
                  ORDER BY seq DESC LIMIT ${limit}`,
              onSome: (pr) =>
                sql<EventRow>`SELECT pr, at, kind, message FROM events WHERE pr = ${pr}
                  ORDER BY seq DESC LIMIT ${limit}`,
            });
            return rows.map((r) => ({ pr: r.pr, at: iso(r.at), kind: r.kind, message: r.message }));
          }).pipe(wrap("read events")),
        // Of equal times, any: the time is all it returns.
        lastEnqueued: (pr) =>
          sql<{ at: number | null }>`SELECT max(at) AS at FROM events
            WHERE pr = ${pr} AND kind = 'enqueued'`.pipe(
            Effect.map((rows) => Option.map(option(rows[0]?.at), iso)),
            wrap("read last enqueued"),
          ),
        lastEnqueue: (prs) =>
          sql<{ seq: number | null }>`SELECT max(seq) AS seq FROM events WHERE kind = 'enqueued'
            AND pr IN (SELECT value FROM json_each(${JSON.stringify(prs)}))`.pipe(
            Effect.map((rows) => option(rows[0]?.seq)),
            wrap("read last enqueue"),
          ),
        recordExit: (trunk, pr, outcome, detail, head, summary, now) =>
          Effect.gen(function* () {
            yield* naturals({ pr, now });
            const summaryJson = yield* encodeSummary(summary);
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                // From the time it last joined: none for a PR ejected before it joined.
                const joined = yield* sql<{ seq: number | null }>`SELECT max(seq) AS seq
                  FROM events WHERE pr = ${pr} AND kind = 'enqueued'`;
                const joinedSeq = joined[0]?.seq ?? null;
                const events =
                  joinedSeq === null
                    ? []
                    : yield* sql<{ at: number; kind: string }>`SELECT at, kind FROM events
                        WHERE pr = ${pr} AND seq >= ${joinedSeq} ORDER BY seq`;
                const enqueuedAt = events[0]?.at ?? null;
                const steps =
                  enqueuedAt === null
                    ? Option.none<Steps.StepTimes>()
                    : Option.some(
                        Steps.stepTimes(events.map((e) => [e.at / 1000, e.kind] as const)),
                      );
                const stepsJson = Option.match(steps, {
                  onNone: () => null,
                  onSome: Steps.toJson,
                });
                yield* fits("exits", {
                  trunk,
                  pr,
                  outcome,
                  detail,
                  summary: summaryJson,
                  enqueued_at: enqueuedAt,
                  steps: stepsJson,
                  head: nullable(head),
                  at: now,
                  joined_seq: joinedSeq,
                });
                yield* sql`INSERT INTO exits
                    (trunk, pr, outcome, detail, summary, enqueued_at, steps, head, at, joined_seq)
                  VALUES (${trunk}, ${pr}, ${outcome}, ${detail}, ${summaryJson},
                    ${enqueuedAt}, ${stepsJson}, ${nullable(head)}, ${now}, ${joinedSeq})`;
                return steps;
              }),
            );
          }).pipe(wrap("record exit")),
        hasLeft: (pr) =>
          sql<{ left: number }>`SELECT EXISTS (
              SELECT 1 FROM exits WHERE pr = ${pr} AND joined_seq = joined.seq
            ) AS left
            FROM (SELECT max(seq) AS seq FROM events WHERE pr = ${pr} AND kind = 'enqueued') joined
            WHERE joined.seq IS NOT NULL`.pipe(
            Effect.map((rows) => rows[0]?.left === 1),
            wrap("read whether a PR left"),
          ),
        enqueueSeq: (pr) =>
          sql<{ seq: number | null }>`SELECT max(seq) AS seq FROM events
            WHERE pr = ${pr} AND kind = 'enqueued'`.pipe(
            Effect.map((rows) => option(rows[0]?.seq)),
            wrap("read a PR's enqueue"),
          ),
        enqueueEnded: (pr, seq) =>
          sql<{ ended: number }>`SELECT EXISTS (
              SELECT 1 FROM exits WHERE pr = ${pr} AND joined_seq = ${seq}
            ) AS ended`.pipe(
            Effect.map((rows) => rows[0]?.ended === 1),
            wrap("read whether an enqueue ended"),
          ),
        exits: (q, now) =>
          Effect.gen(function* () {
            yield* naturals({ now, limit: q.limit });
            if (Option.isSome(q.days)) yield* naturals({ days: q.days.value });
            if (Option.isSome(q.before)) yield* integers({ before: q.before.value });
            // Only the filters given, so `pr = ?` can use `exits_by_pr`.
            const where = [sql`1 = 1`];
            if (Option.isSome(q.author)) {
              where.push(sql`json_extract(summary, '$.author.login') = ${q.author.value}`);
            }
            if (q.outcomes.length > 0) {
              where.push(
                sql`outcome IN (SELECT value FROM json_each(${JSON.stringify(q.outcomes)}))`,
              );
            }
            if (Option.isSome(q.days)) where.push(sql`at > ${now - q.days.value * DAY_MS}`);
            if (Option.isSome(q.before)) where.push(sql`seq < ${q.before.value}`);
            if (Option.isSome(q.pr)) where.push(sql`pr = ${q.pr.value}`);
            const rows = yield* sql<ExitRow>`SELECT seq, trunk, pr, outcome, detail, summary,
                enqueued_at, steps, head, at
              FROM exits WHERE ${sql.and(where)}
              ORDER BY seq DESC LIMIT ${q.limit}`;
            return yield* Effect.forEach(rows, exitRecord);
          }).pipe(wrap("read exits")),
        lastExits: (prs) =>
          sql<ExitRow>`SELECT seq, trunk, pr, outcome, detail, summary, enqueued_at, steps, head, at
            FROM exits
            WHERE seq IN (
              SELECT max(seq) FROM exits
              WHERE pr IN (SELECT value FROM json_each(${JSON.stringify(prs)}))
              GROUP BY pr
            )
            ORDER BY pr`.pipe(
            Effect.flatMap((rows) => Effect.forEach(rows, exitRecord)),
            wrap("read last exits"),
          ),

        setLabelHead: (pr, label, headSha, labelledAt) =>
          Effect.gen(function* () {
            yield* naturals(labelledAt === undefined ? { pr } : { pr, labelledAt });
            yield* fits("label_heads", { pr, label, head_sha: headSha });
            yield* sql`INSERT INTO label_heads (pr, label, head_sha, labelled_at)
              VALUES (${pr}, ${label}, ${headSha}, ${labelledAt ?? null})
              ON CONFLICT (pr, label) DO UPDATE SET head_sha = excluded.head_sha,
                labelled_at = excluded.labelled_at`;
          }).pipe(wrap("save label head")),
        labelling: (pr, label) =>
          sql<{ head_sha: string; labelled_at: number | null }>`SELECT head_sha, labelled_at
            FROM label_heads WHERE pr = ${pr} AND label = ${label}`.pipe(
            Effect.map((rows) =>
              Option.map(option(rows[0]), (r) => ({
                head: r.head_sha,
                at: Option.fromNullishOr(r.labelled_at),
              })),
            ),
            wrap("read label head"),
          ),
        clearLabel: (label) =>
          sql`DELETE FROM label_heads WHERE label = ${label}`.pipe(
            Effect.asVoid,
            wrap("clear a label's heads"),
          ),
        clearLabelHead: (pr, label) =>
          sql`DELETE FROM label_heads WHERE pr = ${pr} AND label = ${label}`.pipe(
            Effect.asVoid,
            wrap("clear label head"),
          ),
        labelRows: sql<{
          pr: number;
          label: string;
          head_sha: string;
          labelled_at: number | null;
        }>`SELECT
            pr, label, head_sha, labelled_at FROM label_heads ORDER BY pr, label`.pipe(
          Effect.map((rows) =>
            rows.map((r) => ({
              pr: r.pr as PrNumber,
              label: r.label,
              head: r.head_sha,
              at: Option.fromNullishOr(r.labelled_at),
            })),
          ),
          wrap("read label rows"),
        ),
        labelHead: (pr, label) =>
          sql<{ head_sha: string }>`SELECT head_sha FROM label_heads
            WHERE pr = ${pr} AND label = ${label}`.pipe(
            Effect.map((rows) => option(rows[0]?.head_sha)),
            wrap("read label head"),
          ),
      });
    }),
  );
}
