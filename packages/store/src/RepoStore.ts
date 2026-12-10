// One repo's queue state: its lanes, its log, the times its PRs left, and fork PRs' label heads.
// Ported from the lane, event, exit and label-head methods of `Store` in
// `crates/store/src/lib.rs`, restricted to the repo whose database this is.
import { Lane, type PrNumber, Steps } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { DAY_MS, decodeJson, encodeJson, iso, nullable, option } from "./internal.ts";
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

const decodeLane = decodeJson(Lane.Lane, "lane");
const encodeLane = encodeJson(Lane.Lane);
const decodeSummary = decodeJson(Lane.PrSummary, "PR summary");
const encodeSummary = encodeJson(Lane.PrSummary);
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
    /** Runs `self` in one transaction: all its writes, or none. Nests as a savepoint. */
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
    readonly exits: (
      query: ExitQuery,
      now: number,
    ) => Effect.Effect<ReadonlyArray<ExitRecord>, StoreError>;
    /** Each PR's last exit, of those that left, by PR. */
    readonly lastExits: (
      prs: ReadonlyArray<PrNumber>,
    ) => Effect.Effect<ReadonlyArray<ExitRecord>, StoreError>;

    /** A fork PR's head when `label` went on it, as the `labeled` webhook told. */
    readonly setLabelHead: (
      pr: PrNumber,
      label: string,
      headSha: string,
    ) => Effect.Effect<void, StoreError>;
    readonly labelHead: (
      pr: PrNumber,
      label: string,
    ) => Effect.Effect<Option.Option<string>, StoreError>;
  }
>()("@mergeloop/store/RepoStore") {
  static readonly layer = Layer.effect(
    RepoStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return RepoStore.of({
        transaction: transaction(sql),
        afterCommit: sql.afterCommit,

        meta: (key) =>
          sql<{ value: string }>`SELECT value FROM meta WHERE key = ${key}`.pipe(
            Effect.map((rows) => option(rows[0]?.value)),
            wrap("read meta"),
          ),
        setMeta: (key, value) =>
          sql`INSERT INTO meta (key, value) VALUES (${key}, ${value})
              ON CONFLICT (key) DO UPDATE SET value = excluded.value`.pipe(
            Effect.asVoid,
            wrap("save meta"),
          ),

        loadLane: (trunk) =>
          sql<{ lane: string }>`SELECT lane FROM lanes WHERE trunk = ${trunk}`.pipe(
            Effect.flatMap((rows) =>
              rows[0] === undefined ? Effect.succeed(Lane.emptyLane) : decodeLane(rows[0].lane),
            ),
            wrap("load lane"),
          ),
        saveLane: (trunk, lane) =>
          Effect.suspend(
            () =>
              sql<{
                version: number;
              }>`INSERT INTO lanes (trunk, lane) VALUES (${trunk}, ${encodeLane(lane)})
              ON CONFLICT (trunk) DO UPDATE SET lane = excluded.lane, version = lanes.version + 1
              RETURNING version`,
          ).pipe(
            Effect.map((rows) => rows[0]?.version ?? 0),
            wrap("save lane"),
          ),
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
          sql<{ seq: number }>`INSERT INTO events (pr, at, kind, message, effect_key)
              VALUES (${pr}, ${now}, ${kind}, ${message}, ${effectKey ?? null})
              ON CONFLICT (effect_key) DO NOTHING
              RETURNING seq`.pipe(
            Effect.map((rows) => rows.length === 1),
            wrap("record event"),
          ),
        events: (pr, limit) =>
          sql<{ pr: number; at: number; kind: string; message: string }>`
            SELECT pr, at, kind, message FROM events
            WHERE ${nullable(pr)} IS NULL OR pr = ${nullable(pr)}
            ORDER BY seq DESC LIMIT ${limit}`.pipe(
            Effect.map((rows) =>
              rows.map((r) => ({ pr: r.pr, at: iso(r.at), kind: r.kind, message: r.message })),
            ),
            wrap("read events"),
          ),
        lastEnqueued: (pr) =>
          sql<{ at: number | null }>`SELECT max(at) AS at FROM events
            WHERE pr = ${pr} AND kind = 'enqueued'`.pipe(
            Effect.map((rows) => Option.map(option(rows[0]?.at), iso)),
            wrap("read last enqueued"),
          ),
        recordExit: (trunk, pr, outcome, detail, head, summary, now) =>
          sql
            .withTransaction(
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
                yield* sql`INSERT INTO exits
                    (trunk, pr, outcome, detail, summary, enqueued_at, steps, head, at, joined_seq)
                  VALUES (${trunk}, ${pr}, ${outcome}, ${detail}, ${encodeSummary(summary)},
                    ${enqueuedAt}, ${Option.match(steps, { onNone: () => null, onSome: Steps.toJson })},
                    ${nullable(head)}, ${now}, ${joinedSeq})`;
                return steps;
              }),
            )
            .pipe(wrap("record exit")),
        hasLeft: (pr) =>
          sql<{ left: number }>`SELECT EXISTS (
              SELECT 1 FROM exits WHERE pr = ${pr} AND joined_seq = joined.seq
            ) AS left
            FROM (SELECT max(seq) AS seq FROM events WHERE pr = ${pr} AND kind = 'enqueued') joined
            WHERE joined.seq IS NOT NULL`.pipe(
            Effect.map((rows) => rows[0]?.left === 1),
            wrap("read whether a PR left"),
          ),
        exits: (q, now) =>
          Effect.suspend(() => {
            const since = Option.match(q.days, {
              onNone: () => null,
              onSome: (days) => now - days * DAY_MS,
            });
            const author = nullable(q.author);
            const before = nullable(q.before);
            const pr = nullable(q.pr);
            return sql<ExitRow>`SELECT seq, trunk, pr, outcome, detail, summary, enqueued_at,
                steps, head, at
              FROM exits
              WHERE (${author} IS NULL OR json_extract(summary, '$.author.login') = ${author})
                AND (${q.outcomes.length} = 0
                  OR outcome IN (SELECT value FROM json_each(${JSON.stringify(q.outcomes)})))
                AND (${since} IS NULL OR at > ${since})
                AND (${before} IS NULL OR seq < ${before})
                AND (${pr} IS NULL OR pr = ${pr})
              ORDER BY seq DESC LIMIT ${q.limit}`;
          }).pipe(
            Effect.flatMap((rows) => Effect.forEach(rows, exitRecord)),
            wrap("read exits"),
          ),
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

        setLabelHead: (pr, label, headSha) =>
          sql`INSERT INTO label_heads (pr, label, head_sha) VALUES (${pr}, ${label}, ${headSha})
            ON CONFLICT (pr, label) DO UPDATE SET head_sha = excluded.head_sha`.pipe(
            Effect.asVoid,
            wrap("save label head"),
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
