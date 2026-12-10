// The dashboard's reads of a workspace's history, over the projections. Ported from `exits`,
// `last_exits`, `exit_stats`, `developer_stats`, `step_stats`, `merged_by_day`, `spends` (summed
// as the dashboard's `llm_stats` summed it) and `lanes` of `Store`, `reviews_since` and
// `reviews_of_prs_since` of `ReviewStore`, and the review statistics of
// `crates/web/src/review_stats.rs`.
//
// Every read takes the installation and filters on each row's own `installation_id`, the one it
// was written under: never on a join, so a repository that moved to another installation leaves
// its history where it was made. `repos` is joined only for the name to show. Statistics are
// computed in SQLite and return a row per group, never per exit.
import { Lane, ReviewStatus, type Spend, Steps } from "@mergeloop/core";
import { type StoreError, wrap } from "@mergeloop/store/errors";
import { DAY_MS, decodeJson, iso, naturals, option } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { Batch } from "./Batch.ts";
import { boundedList } from "./internal.ts";
import { type AnswerFact, AnswerFacts, type FindingFact, FindingFacts } from "./Projection.ts";

/** Which PRs a read counts within the installation: one repo's or all, one author's or all. */
export interface Slice {
  /** `None` for every repo of the workspace. */
  readonly repoId: Option.Option<number>;
  /** Only these repos, such as those a user can read. `None` for every repo. */
  readonly within: Option.Option<ReadonlyArray<number>>;
  /** A GitHub login, compared exactly. `None` for every author. */
  readonly author: Option.Option<string>;
}

export const everything: Slice = {
  repoId: Option.none(),
  within: Option.none(),
  author: Option.none(),
};

/** A time a PR left the queue: how, and the PR as it was then. */
export interface ExitRecord {
  /** Assigned when the exit was projected: later projections have higher ids. A page's cursor. */
  readonly id: number;
  readonly repoId: number;
  /** As GitHub called the repo last, in this installation. */
  readonly repo: string;
  readonly trunk: string;
  readonly pr: number;
  readonly outcome: string;
  readonly detail: string;
  readonly summary: Lane.PrSummary;
  readonly enqueuedAt: Option.Option<string>;
  readonly steps: Option.Option<Steps.StepTimes>;
  readonly head: Option.Option<string>;
  readonly at: string;
}

/** Which exits to list, the latest projected first: Rust's order by id. */
export interface ExitQuery {
  readonly installationId: number;
  readonly slice: Slice;
  /** Outcomes to keep, compared exactly. Empty keeps all. */
  readonly outcomes: ReadonlyArray<string>;
  /** Only exits from the last `days`. `None` takes them all. */
  readonly days: Option.Option<number>;
  /** Only exits of lower id: the page after the one that ended with it. */
  readonly before: Option.Option<number>;
  readonly limit: number;
  /** One PR's. Its number says nothing without a repo in `slice`. */
  readonly pr: Option.Option<number>;
}

/** The repo a statistic is of: `None` for every repo of the slice together. */
export interface RepoLabel {
  readonly repoId: number;
  readonly name: string;
}

export interface ExitStats {
  readonly repo: Option.Option<RepoLabel>;
  readonly merged: number;
  readonly ejected: number;
  /** Dequeued or cancelled: the label came off, or the PR closed. */
  readonly removed: number;
  /** Seconds from joining the queue to merging, of the merged PRs. `None` without any. */
  readonly p50Secs: Option.Option<number>;
  readonly p95Secs: Option.Option<number>;
}

export interface DeveloperStats {
  /** As of their latest exit in the stretch. */
  readonly author: Lane.Person;
  readonly merged: number;
  readonly ejected: number;
  readonly removed: number;
  readonly p50Secs: Option.Option<number>;
  readonly p95Secs: Option.Option<number>;
}

export interface StepStats {
  readonly step: Steps.Step;
  readonly meanSecs: number;
  readonly p50Secs: number;
  readonly p95Secs: number;
}

export interface SavedLane {
  readonly repoId: number;
  readonly repo: string;
  readonly trunk: string;
  readonly lane: Lane.Lane;
  readonly version: number;
}

/** What the statistics know of one review. */
export interface ReviewFact {
  readonly repoId: number;
  readonly reviewId: number;
  readonly number: number;
  readonly status: ReviewStatus.ReviewStatus;
  readonly answered: boolean;
  readonly waitedSecs: Option.Option<number>;
  readonly findings: ReadonlyArray<FindingFact>;
  readonly answers: Readonly<Record<string, AnswerFact>>;
  readonly createdAt: string;
}

export interface ReviewStats {
  /** The PRs first reviewed in the last `days`, each with its whole history. */
  readonly days: number;
  readonly prs: number;
  readonly changes: {
    readonly fixed: number;
    readonly wrong: number;
    readonly intended: number;
    readonly dismissed: number;
    readonly open: number;
  };
  readonly rounds: {
    readonly passed: number;
    readonly firstReview: number;
    readonly oneRound: number;
    readonly fivePlus: number;
    readonly meanReviews: Option.Option<number>;
    readonly notPassed: number;
  };
  readonly humans: {
    readonly askedPrs: number;
    readonly answered: number;
    readonly waitP50Secs: Option.Option<number>;
  };
}

/** The agent runs of one model at one effort, for one task: Rust's `LlmRunsView`. */
export interface SpendStats {
  /** `None` in events from before the job named them. */
  readonly model: Option.Option<string>;
  readonly effort: Option.Option<string>;
  readonly task: Spend.SpendTask;
  readonly runs: number;
  /** The runs that did not do their task. */
  readonly failed: number;
  readonly turns: number;
  /** Of the runs whose cost is known. */
  readonly costUsd: number;
  /** The runs without a cost. */
  readonly unpriced: number;
}

/** A group's `percentile_cont(0.5)`, `percentile_cont(0.95)` and `avg`: `null` for no rows. */
interface Percentiles {
  readonly p50: number | null;
  readonly p95: number | null;
  readonly mean: number | null;
}

type ExitRowDb = {
  id: number;
  repo_id: number;
  name: string;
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

type ReviewRowDb = {
  repo_id: number;
  review_id: number;
  number: number;
  status: string;
  answered: number;
  waited_secs: number | null;
  findings: string;
  answers: string;
  created_at: number;
};

const decodeSummary = decodeJson(Lane.PrSummary, "PR summary");
const decodeSteps = decodeJson(Steps.StepTimes, "step times");
const decodePerson = decodeJson(Lane.Person, "author");
const decodeFindings = decodeJson(FindingFacts, "findings");
const decodeAnswers = decodeJson(AnswerFacts, "answers");
const decodeLane = Schema.decodeUnknownEffect(Lane.Lane);
const decodeStatus = Schema.decodeUnknownEffect(ReviewStatus.ReviewStatus);

const EXIT_COLUMNS = `e.id, e.repo_id, r.name, e.trunk, e.pr, e.outcome, e.detail, e.summary,
  e.enqueued_at, e.steps, e.head, e.at`;

/** The name to show: the row's repo in the row's own installation. */
const NAMED = `JOIN repos r ON r.installation_id = e.installation_id AND r.repo_id = e.repo_id`;

const REMOVED = "('dequeued', 'cancelled', 'merged-outside')";

const exitRecord = (row: ExitRowDb): Effect.Effect<ExitRecord, StoreError> =>
  Effect.gen(function* () {
    const steps = row.steps === null ? Option.none() : Option.some(yield* decodeSteps(row.steps));
    return {
      id: row.id,
      repoId: row.repo_id,
      repo: row.name,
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

const reviewFact = (row: ReviewRowDb) =>
  Effect.gen(function* () {
    return {
      repoId: row.repo_id,
      reviewId: row.review_id,
      number: row.number,
      status: yield* decodeStatus(row.status).pipe(wrap("bad review status")),
      answered: row.answered === 1,
      waitedSecs: option(row.waited_secs),
      findings: yield* decodeFindings(row.findings),
      answers: yield* decodeAnswers(row.answers),
      createdAt: iso(row.created_at),
    } satisfies ReviewFact;
  });

/**
 * Postgres's `percentile_cont(p)` of a group of `n` ordered values, from the values `at` the
 * 1-based ranks it reads: `floor` and `ceil` of `p * (n - 1)`, interpolated as `float8_lerp`
 * does, `lo + (pos - floor(pos)) * (hi - lo)`, the one form on either side of 0.5.
 */
export const interpolate = (
  n: number,
  at: ReadonlyMap<number, number>,
  p: number,
): number | null => {
  if (n === 0) return null;
  const pos = p * (n - 1);
  const first = Math.floor(pos);
  const second = Math.ceil(pos);
  const lo = at.get(first + 1);
  const hi = at.get(second + 1);
  if (lo === undefined || hi === undefined) return null;
  return first === second ? lo : lo + (pos - first) * (hi - lo);
};

/** Rust's `review_stats`, on facts read whole: the SQL of `History.reviewStats` matches it. */
export const reviewStats = (reviews: ReadonlyArray<ReviewFact>, days: number): ReviewStats => {
  const byPr = new Map<string, Array<ReviewFact>>();
  for (const r of reviews) {
    const key = `${r.repoId}/${r.number}`;
    byPr.set(key, [...(byPr.get(key) ?? []), r]);
  }
  const prs = [...byPr.values()].map((of) => {
    const sorted = [...of].sort((a, b) => a.reviewId - b.reviewId);
    const i = sorted.findIndex((r) => r.status === "approved");
    return i < 0 ? sorted : sorted.slice(0, i + 1);
  });
  const changes = { fixed: 0, wrong: 0, intended: 0, dismissed: 0, open: 0 };
  for (const j of prs.flat().flatMap((r) => r.findings)) {
    if (j.lean === "change" && (j.sentBack || j.withdrawn || j.asked))
      changes[j.outcome ?? "open"]++;
  }
  const rounds = {
    passed: 0,
    firstReview: 0,
    oneRound: 0,
    fivePlus: 0,
    meanReviews: Option.none<number>(),
    notPassed: 0,
  };
  let total = 0;
  for (const of of prs) {
    const passed = of.at(-1)?.status === "approved";
    if (!passed) {
      rounds.notPassed++;
      continue;
    }
    const n = of.filter((r) => ["changes", "asks", "failed"].includes(r.status)).length + 1;
    rounds.passed++;
    total += n;
    if (n === 1) rounds.firstReview++;
    if (n <= 2) rounds.oneRound++;
    if (n >= 5) rounds.fivePlus++;
  }
  if (rounds.passed > 0) rounds.meanReviews = Option.some(total / rounds.passed);
  const asked = (r: ReviewFact) => ReviewStatus.waitsOnAHuman(r.status) || r.answered;
  const waits = prs
    .flat()
    .flatMap((r) => Option.toArray(r.waitedSecs))
    .sort((a, b) => a - b);
  return {
    days,
    prs: prs.length,
    changes,
    rounds,
    humans: {
      askedPrs: prs.filter((of) => of.some(asked)).length,
      answered: prs.flat().filter((r) => r.answered).length,
      waitP50Secs: option(waits[Math.floor(waits.length / 2)]),
    },
  };
};

export class History extends Context.Service<
  History,
  {
    /**
     * The installation's exits, the latest projected first, paging by `id`: a page never skips
     * or repeats an exit, and one projected late shows at the top whatever its time.
     */
    readonly exits: (
      query: ExitQuery,
      now: number,
    ) => Effect.Effect<ReadonlyArray<ExitRecord>, StoreError>;
    /** Each PR's last exit from the repo's queue in the installation, of those that left, by PR. */
    readonly lastExits: (
      installationId: number,
      repoId: number,
      prs: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyArray<ExitRecord>, StoreError>;
    /**
     * Each repo's of the slice, by name, then the slice's together, from `fromDays` ago to
     * `toDays` ago. The last row is there even with no exits.
     */
    readonly exitStats: (
      installationId: number,
      slice: Slice,
      fromDays: number,
      toDays: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<ExitStats>, StoreError>;
    /** Each author's in the last `days`, by login. A deleted account's PRs count for none. */
    readonly developerStats: (
      installationId: number,
      slice: Slice,
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<DeveloperStats>, StoreError>;
    /** Of the PRs merged in the last `days`, in the order of `Steps.ALL`. Empty without any. */
    readonly stepStats: (
      installationId: number,
      slice: Slice,
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<StepStats>, StoreError>;
    /** The PRs merged on each of the last `days` UTC days, today last. */
    readonly mergedByDay: (
      installationId: number,
      slice: Slice,
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<number>, StoreError>;
    /**
     * The agent runs of the last `days`, summed per model, effort and task: what Rust's
     * `spends` gave the dashboard's `llm_stats` to sum, summed here. With an author, only the
     * runs on PRs that left the queue: a PR's author is known from its exit.
     */
    readonly spendStats: (
      installationId: number,
      slice: Slice,
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<SpendStats>, StoreError>;
    /** The installation's lanes of live repos, by repo name and trunk. */
    readonly lanes: (installationId: number) => Effect.Effect<ReadonlyArray<SavedLane>, StoreError>;
    /** The reviews made in the last `days`, newest first. */
    readonly reviewsSince: (
      installationId: number,
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<ReviewFact>, StoreError>;
    /** Every review of the PRs first reviewed in the last `days`, newest first. */
    readonly reviewsOfPrsSince: (
      installationId: number,
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<ReviewFact>, StoreError>;
    /** `reviewStats` of the slice's PRs first reviewed in the last `days`. The author is ignored. */
    readonly reviewStats: (
      installationId: number,
      slice: Slice,
      days: number,
      now: number,
    ) => Effect.Effect<ReviewStats, StoreError>;
  }
>()("@mergeloop/workspace/History") {
  static readonly layer = Layer.effect(
    History,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;

      /** The slice, on alias `e`, within the installation; and its author, if `authored`. */
      const sliced = (installationId: number, slice: Slice, authored = true) =>
        Effect.gen(function* () {
          yield* naturals({ installationId });
          const where: Array<Statement.Fragment> = [sql`e.installation_id = ${installationId}`];
          if (Option.isSome(slice.repoId)) where.push(sql`e.repo_id = ${slice.repoId.value}`);
          if (Option.isSome(slice.within)) {
            const json = yield* boundedList("repos", slice.within.value);
            where.push(sql`e.repo_id IN (SELECT value FROM json_each(${json}))`);
          }
          if (authored && Option.isSome(slice.author)) {
            where.push(sql`e.author_login = ${slice.author.value}`);
          }
          return sql.and(where);
        });

      /**
       * p50, p95 and the mean of `value` per group of `group` (`NULL`: one group): the count and
       * mean per group, then each value `percentile_cont` reads, by its rank, as one row. Rows
       * read stay a few per group whatever its size; the indexes `exits_merged_*` and
       * `exit_steps_by_step` hold each group's values in order, so a rank costs no sort.
       */
      const percentiles = (
        group: string,
        from: Statement.Fragment,
        value: string,
      ): Effect.Effect<Map<string, Percentiles>, unknown> =>
        Effect.gen(function* () {
          const v = sql.literal(value);
          const g = sql.literal(group);
          const where = sql`${from} AND ${v} IS NOT NULL`;
          const groups = yield* sql<{ g: string | number | null; n: number; mean: number }>`
            SELECT ${g} AS g, count(*) AS n, avg(${v}) AS mean ${where} GROUP BY ${g}`;
          const wanted = groups.flatMap((row) =>
            [
              ...new Set(
                [0.5, 0.95].flatMap((p) => [
                  Math.floor(p * (row.n - 1)),
                  Math.ceil(p * (row.n - 1)),
                ]),
              ),
            ].map((offset) => ({ row, offset })),
          );
          const values: Array<number | undefined> = [];
          // D1 takes a batch of 2,000 statements; 500 leaves room.
          for (let i = 0; i < wanted.length; i += 500) {
            const results = yield* batch.run(
              wanted.slice(i, i + 500).map(({ row, offset }) => {
                const mine = row.g === null ? sql`1 = 1` : sql`${g} = ${row.g}`;
                return sql<{ v: number }>`SELECT ${v} AS v ${where} AND ${mine}
                  ORDER BY ${v} LIMIT 1 OFFSET ${offset}`;
              }),
            );
            for (const r of results) values.push(r[0]?.v);
          }
          const at = new Map<string, Map<number, number>>();
          for (const [i, { row, offset }] of wanted.entries()) {
            const found = values[i];
            const key = String(row.g);
            const m = at.get(key) ?? new Map<number, number>();
            if (found !== undefined) m.set(offset + 1, found);
            at.set(key, m);
          }
          return new Map(
            groups.map((row) => {
              const ranks = at.get(String(row.g)) ?? new Map<number, number>();
              return [
                String(row.g),
                {
                  p50: interpolate(row.n, ranks, 0.5),
                  p95: interpolate(row.n, ranks, 0.95),
                  mean: row.mean,
                },
              ] as const;
            }),
          );
        });

      const days = (args: Readonly<Record<string, number>>) => naturals(args);

      const reviewsWhere = (extra: Statement.Fragment) =>
        sql<ReviewRowDb>`SELECT f.repo_id, f.review_id, f.number, f.status, f.answered,
            f.waited_secs, f.findings, f.answers, f.created_at
          FROM review_facts f WHERE ${extra}
          ORDER BY f.created_at DESC, f.repo_id DESC, f.review_id DESC`.pipe(
          Effect.flatMap((rows) => Effect.forEach(rows, reviewFact)),
        );

      /**
       * `prs`: the PRs first reviewed after `since`, those with a review since and none before,
       * found from the window by `review_facts_by_created`, never all of time; then `f`, their
       * every review, by `review_facts_by_pr`. `scope` filters on alias `g`.
       */
      const ofPrsFirstReviewedSince = (
        installationId: number,
        since: number,
        scope: Statement.Fragment,
      ) =>
        sql`prs AS MATERIALIZED (SELECT DISTINCT g.repo_id, g.number
            FROM review_facts g INDEXED BY review_facts_by_created
            WHERE g.installation_id = ${installationId} AND g.created_at > ${since} AND ${scope}
              AND NOT EXISTS (SELECT 1 FROM review_facts o
                WHERE o.installation_id = ${installationId} AND o.repo_id = g.repo_id
                  AND o.number = g.number AND o.created_at <= ${since})),
          f AS MATERIALIZED (SELECT r.* FROM prs JOIN review_facts r ON r.installation_id = ${installationId}
            AND r.repo_id = prs.repo_id AND r.number = prs.number)`;

      return History.of({
        exits: (q, now) =>
          Effect.gen(function* () {
            yield* naturals({ now, limit: q.limit });
            if (Option.isSome(q.days)) yield* naturals({ days: q.days.value });
            if (Option.isSome(q.before)) yield* naturals({ before: q.before.value });
            const where = [yield* sliced(q.installationId, q.slice)];
            if (q.outcomes.length > 0) {
              const json = yield* boundedList("outcomes", q.outcomes);
              where.push(sql`e.outcome IN (SELECT value FROM json_each(${json}))`);
            }
            if (Option.isSome(q.days)) where.push(sql`e.at > ${now - q.days.value * DAY_MS}`);
            if (Option.isSome(q.before)) where.push(sql`e.id < ${q.before.value}`);
            if (Option.isSome(q.pr)) where.push(sql`e.pr = ${q.pr.value}`);
            const rows = yield* sql<ExitRowDb>`SELECT ${sql.literal(EXIT_COLUMNS)}
              FROM exits e ${sql.literal(NAMED)} WHERE ${sql.and(where)}
              ORDER BY e.id DESC LIMIT ${q.limit}`;
            return yield* Effect.forEach(rows, exitRecord);
          }).pipe(wrap("read exits")),
        lastExits: (installationId, repoId, prs) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, repoId });
            const json = yield* boundedList("PRs", prs);
            const rows = yield* sql<ExitRowDb>`SELECT ${sql.literal(EXIT_COLUMNS)}
              FROM exits e ${sql.literal(NAMED)}
              WHERE e.id IN (
                SELECT max(id) FROM exits
                WHERE installation_id = ${installationId} AND repo_id = ${repoId}
                  AND pr IN (SELECT value FROM json_each(${json}))
                GROUP BY pr)
              ORDER BY e.pr`;
            return yield* Effect.forEach(rows, exitRecord);
          }).pipe(wrap("read last exits")),
        exitStats: (installationId, slice, fromDays, toDays, now) =>
          Effect.gen(function* () {
            yield* days({ fromDays, toDays, now });
            const where = sql`${yield* sliced(installationId, slice)}
              AND e.at > ${now - fromDays * DAY_MS} AND e.at <= ${now - toDays * DAY_MS}`;
            const counts = yield* sql<{
              repo_id: number;
              name: string;
              merged: number;
              ejected: number;
              removed: number;
            }>`SELECT e.repo_id, r.name, sum(e.outcome = 'merged') AS merged,
                sum(e.outcome = 'ejected') AS ejected,
                sum(e.outcome IN ${sql.literal(REMOVED)}) AS removed
              FROM exits e ${sql.literal(NAMED)} WHERE ${where}
              GROUP BY e.repo_id ORDER BY r.name, e.repo_id`;
            const merged = sql`FROM exits e WHERE ${where} AND e.outcome = 'merged'`;
            const byRepo = yield* percentiles("e.repo_id", merged, "e.duration_secs");
            const all = yield* percentiles("NULL", merged, "e.duration_secs");
            const p = (q: Percentiles | undefined) => ({
              p50Secs: option(q?.p50),
              p95Secs: option(q?.p95),
            });
            const sum = (k: "merged" | "ejected" | "removed") =>
              counts.reduce((n, c) => n + c[k], 0);
            return [
              ...counts.map((c) => ({
                repo: Option.some({ repoId: c.repo_id, name: c.name }),
                merged: c.merged,
                ejected: c.ejected,
                removed: c.removed,
                ...p(byRepo.get(String(c.repo_id))),
              })),
              {
                repo: Option.none(),
                merged: sum("merged"),
                ejected: sum("ejected"),
                removed: sum("removed"),
                ...p(all.get("null")),
              },
            ];
          }).pipe(wrap("read exit stats")),
        developerStats: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            const where = sql`${yield* sliced(installationId, slice)}
              AND e.author_login IS NOT NULL AND e.at > ${now - n * DAY_MS}`;
            const rows = yield* sql<{
              login: string;
              author: string;
              merged: number;
              ejected: number;
              removed: number;
            }>`WITH g AS (SELECT e.author_login AS login, max(e.id) AS last,
                  sum(e.outcome = 'merged') AS merged, sum(e.outcome = 'ejected') AS ejected,
                  sum(e.outcome IN ${sql.literal(REMOVED)}) AS removed
                FROM exits e WHERE ${where} GROUP BY e.author_login)
              SELECT g.login, json_extract(x.summary, '$.author') AS author, g.merged, g.ejected,
                g.removed
              FROM g JOIN exits x ON x.id = g.last ORDER BY g.login`;
            const ps = yield* percentiles(
              "e.author_login",
              sql`FROM exits e WHERE ${where} AND e.outcome = 'merged'`,
              "e.duration_secs",
            );
            return yield* Effect.forEach(rows, (r) =>
              Effect.map(decodePerson(r.author), (author) => ({
                author,
                merged: r.merged,
                ejected: r.ejected,
                removed: r.removed,
                p50Secs: option(ps.get(r.login)?.p50),
                p95Secs: option(ps.get(r.login)?.p95),
              })),
            );
          }).pipe(wrap("read developer stats")),
        stepStats: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            // `exit_steps` holds merged exits' only, with their time and author: as `e`.
            const from = sql`FROM exit_steps e
              WHERE ${yield* sliced(installationId, slice)} AND e.at > ${now - n * DAY_MS}`;
            const ps = yield* percentiles("e.step", from, "e.secs");
            return Steps.ALL.flatMap((step) => {
              const p = ps.get(step);
              return p === undefined
                ? []
                : [{ step, meanSecs: p.mean ?? 0, p50Secs: p.p50 ?? 0, p95Secs: p.p95 ?? 0 }];
            });
          }).pipe(wrap("read step stats")),
        mergedByDay: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            if (n === 0) return [];
            const today = Math.floor(now / DAY_MS) * DAY_MS;
            const from = today - (n - 1) * DAY_MS;
            const rows = yield* sql<{ day: number; merged: number }>`SELECT
                CAST((e.at - ${from}) / ${sql.literal(String(DAY_MS))} AS INTEGER) AS day,
                count(*) AS merged
              FROM exits e WHERE ${yield* sliced(installationId, slice)}
                AND e.outcome = 'merged' AND e.at >= ${from} AND e.at < ${today + DAY_MS}
              GROUP BY day`;
            const counts = Array.from({ length: n }, () => 0);
            for (const r of rows) counts[r.day] = r.merged;
            return counts;
          }).pipe(wrap("read merged by day")),
        spendStats: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            const where = [yield* sliced(installationId, slice, false)];
            if (Option.isSome(slice.author)) {
              where.push(sql`EXISTS (SELECT 1 FROM exits x
                WHERE x.installation_id = e.installation_id AND x.repo_id = e.repo_id
                  AND x.pr = e.pr AND x.author_login = ${slice.author.value})`);
            }
            const rows = yield* sql<{
              model: string | null;
              effort: string | null;
              task: Spend.SpendTask;
              runs: number;
              failed: number;
              turns: number;
              cost: number;
              unpriced: number;
            }>`SELECT e.model, e.effort, e.task, count(*) AS runs, sum(1 - e.done) AS failed,
                sum(e.turns) AS turns, total(e.cost_usd) AS cost,
                sum(e.cost_usd IS NULL) AS unpriced
              FROM events e WHERE ${sql.and(where)} AND e.task IS NOT NULL
                AND e.at > ${now - n * DAY_MS}
              GROUP BY e.model, e.effort, e.task ORDER BY e.model, e.effort, e.task`;
            return rows.map((r) => ({
              model: option(r.model),
              effort: option(r.effort),
              task: r.task,
              runs: r.runs,
              failed: r.failed,
              turns: r.turns,
              costUsd: r.cost,
              unpriced: r.unpriced,
            }));
          }).pipe(wrap("read spend stats")),
        // One batch: a header and its entries from one version, whatever commits between.
        lanes: (installationId) =>
          Effect.gen(function* () {
            const live = sql`JOIN repos r ON r.installation_id = l.installation_id
              AND r.repo_id = l.repo_id AND r.gone_at IS NULL`;
            const [headers, entries] = yield* batch.run([
              sql<{
                repo_id: number;
                name: string;
                trunk: string;
                header: string;
                version: number;
              }>`SELECT l.repo_id, r.name, l.trunk, l.header, l.version FROM lane_views l ${live}
                WHERE l.installation_id = ${installationId} AND l.header IS NOT NULL
                ORDER BY r.name, l.trunk`,
              sql<{ repo_id: number; trunk: string; entry: string }>`SELECT x.repo_id, x.trunk,
                  x.entry
                FROM lane_entries x JOIN lane_views l ON l.installation_id = x.installation_id
                  AND l.repo_id = x.repo_id AND l.trunk = x.trunk AND l.version = x.version
                WHERE x.installation_id = ${installationId}
                ORDER BY x.repo_id, x.trunk, x.position`,
            ]);
            const of = new Map<string, Array<unknown>>();
            for (const e of entries) {
              const key = `${e.repo_id}\u0000${e.trunk}`;
              of.set(key, [...(of.get(key) ?? []), JSON.parse(e.entry)]);
            }
            return yield* Effect.forEach(headers, (h) =>
              Effect.map(
                decodeLane({
                  ...JSON.parse(h.header),
                  entries: of.get(`${h.repo_id}\u0000${h.trunk}`) ?? [],
                }).pipe(wrap("bad lane")),
                (lane) => ({
                  repoId: h.repo_id,
                  repo: h.name,
                  trunk: h.trunk,
                  lane,
                  version: h.version,
                }),
              ),
            );
          }).pipe(wrap("read lanes")),
        reviewsSince: (installationId, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            return yield* reviewsWhere(
              sql`f.installation_id = ${installationId} AND f.created_at > ${now - n * DAY_MS}`,
            );
          }).pipe(wrap("read reviews")),
        reviewsOfPrsSince: (installationId, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            const rows = yield* sql<ReviewRowDb>`WITH ${ofPrsFirstReviewedSince(
              installationId,
              now - n * DAY_MS,
              sql`1 = 1`,
            )}
              SELECT f.repo_id, f.review_id, f.number, f.status, f.answered, f.waited_secs,
                f.findings, f.answers, f.created_at
              FROM f ORDER BY f.created_at DESC, f.repo_id DESC, f.review_id DESC`;
            return yield* Effect.forEach(rows, reviewFact);
          }).pipe(wrap("read reviews of PRs")),
        reviewStats: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            const scope = Option.isSome(slice.repoId)
              ? sql`g.repo_id = ${slice.repoId.value}`
              : sql`1 = 1`;
            const within = Option.isSome(slice.within)
              ? sql`g.repo_id IN (SELECT value FROM json_each(${yield* boundedList(
                  "repos",
                  slice.within.value,
                )}))`
              : sql`1 = 1`;
            // Each PR's reviews up to its first approval: `included`.
            const included = sql`WITH ${ofPrsFirstReviewedSince(
              installationId,
              now - n * DAY_MS,
              sql`${scope} AND ${within}`,
            )},
              cut AS (SELECT repo_id, number, min(CASE WHEN status = 'approved' THEN review_id END)
                AS approved FROM f GROUP BY repo_id, number),
              included AS (SELECT f.*, cut.approved FROM f JOIN cut USING (repo_id, number)
                WHERE cut.approved IS NULL OR f.review_id <= cut.approved)`;
            const [prs] = yield* sql<{
              prs: number;
              passed: number;
              first_review: number;
              one_round: number;
              five_plus: number;
              total: number;
              asked_prs: number;
              answered: number;
            }>`${included},
              per_pr AS (SELECT approved IS NOT NULL AS passed,
                  sum(status IN ('changes', 'asks', 'failed')) + 1 AS n,
                  max(status IN ('asks', 'failed') OR answered = 1) AS asked,
                  sum(answered) AS answered
                FROM included GROUP BY repo_id, number)
              SELECT count(*) AS prs, coalesce(sum(passed), 0) AS passed,
                coalesce(sum(passed AND n = 1), 0) AS first_review,
                coalesce(sum(passed AND n <= 2), 0) AS one_round,
                coalesce(sum(passed AND n >= 5), 0) AS five_plus,
                coalesce(sum(CASE WHEN passed THEN n ELSE 0 END), 0) AS total,
                coalesce(sum(asked), 0) AS asked_prs, coalesce(sum(answered), 0) AS answered
              FROM per_pr`;
            const outcomes = yield* sql<{ outcome: string | null; n: number }>`${included}
              SELECT json_extract(j.value, '$.outcome') AS outcome, count(*) AS n
              FROM included, json_each(included.findings) j
              WHERE json_extract(j.value, '$.lean') = 'change'
                AND (json_extract(j.value, '$.sentBack') OR json_extract(j.value, '$.withdrawn')
                  OR json_extract(j.value, '$.asked'))
              GROUP BY outcome`;
            const [wait] = yield* sql<{ w: number }>`${included},
              w AS (SELECT waited_secs AS w, row_number() OVER (ORDER BY waited_secs) - 1 AS i,
                count(*) OVER () AS n FROM included WHERE waited_secs IS NOT NULL)
              SELECT w FROM w WHERE i = n / 2`;
            const changes = { fixed: 0, wrong: 0, intended: 0, dismissed: 0, open: 0 };
            for (const o of outcomes) {
              const k = (o.outcome ?? "open") as keyof typeof changes;
              if (k in changes) changes[k] += o.n;
            }
            const s = prs ?? {
              prs: 0,
              passed: 0,
              first_review: 0,
              one_round: 0,
              five_plus: 0,
              total: 0,
              asked_prs: 0,
              answered: 0,
            };
            return {
              days: n,
              prs: s.prs,
              changes,
              rounds: {
                passed: s.passed,
                firstReview: s.first_review,
                oneRound: s.one_round,
                fivePlus: s.five_plus,
                meanReviews: s.passed > 0 ? Option.some(s.total / s.passed) : Option.none(),
                notPassed: s.prs - s.passed,
              },
              humans: {
                askedPrs: s.asked_prs,
                answered: s.answered,
                waitP50Secs: option(wait?.w),
              },
            } satisfies ReviewStats;
          }).pipe(wrap("read review stats")),
      });
    }),
  );
}
