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
import { StoreError, wrap } from "@mergeloop/store/errors";
import { DAY_MS, decodeJson, iso, naturals, option, utf8Bytes } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { Batch } from "./Batch.ts";
import { boundedList, chunksOf, LIST_BYTES } from "./internal.ts";
import { type AnswerFact, AnswerFacts, type FindingFact, FindingFacts } from "./Projection.ts";
import { ON, type Page, pageSize } from "./Workspaces.ts";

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

/**
 * The agent runs of one model at one effort, for one task: Rust's `LlmRunsView`. The cost is the
 * model proxy's meter; the runs, failures and turns are what the jobs' own events said, which the
 * meter cannot see, for display only.
 */
export interface SpendStats {
  /** The grant's model. `Option` as Rust's, whose events from before the job named it had none. */
  readonly model: Option.Option<string>;
  readonly effort: Option.Option<string>;
  readonly task: Spend.SpendTask;
  /** Each listed job's runs: the one the meter proves, or as many as its events told of. */
  readonly runs: number;
  /** The runs that did not do their task, as the jobs' events told. */
  readonly failed: number;
  /** As the jobs' events told. */
  readonly turns: number;
  /** The meter's, of the jobs counted in dollars. */
  readonly costUsd: number;
  /** The runs of jobs the meter counted in tokens, which have no cost: an unpriced model, a plan. */
  readonly unpriced: number;
  /** The id of the group's first run: the order Rust's `llm_stats` met the groups in. */
  readonly first: number;
}

/** A job's generation calls, over its attempts: refused by a provider, and answered by a model. */
export interface JobCalls {
  readonly refusals: number;
  readonly responses: number;
}

/** A live repo of the installation, by the name GitHub gives it now. */
/** `name` with its ASCII letters in lower case, as SQLite's `lower` makes it; others as they are. */
const asciiLower = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** A queue event as D1's projection keeps it. */
export interface ProjectedEvent {
  readonly pr: number;
  /** RFC 3339 in UTC, to the millisecond. */
  readonly at: string;
  readonly kind: string;
  readonly message: string;
}

export interface NamedRepo {
  readonly repoId: number;
  readonly name: string;
  /** Its queue runs (`isOn`): on, of an installation not suspended. */
  readonly on: boolean;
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
 * does, `lo + (pos - floor(pos)) * (hi - lo)`, the one form on either side of 0.5. A Postgres
 * build that fuses that multiply and add (arm64) can differ from it in the last digit.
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

/**
 * The most groups a statistic returns: repositories for `exitStats`, authors for
 * `developerStats`, the largest first. Each costs one statement of the one batch that reads them
 * all as one snapshot.
 */
export const MAX_GROUPS = 200;

/** The most days `mergedByDay` counts: what `Retention` keeps, and a little more. */
export const MAX_DAYS = 400;

/** Groups, the largest `MAX_GROUPS` of them; `truncated` when there were more. */
export interface Grouped<A> {
  readonly rows: ReadonlyArray<A>;
  readonly truncated: boolean;
}

/** The most lanes a page of `lanes` holds: a lane may take a Durable Object's 8 MiB. */
export const MAX_LANES = 5;

/** Where a page of lanes starts: after this repo name and trunk. */
export interface LaneCursor {
  readonly repo: string;
  readonly trunk: string;
}

/** Where a page of reviews starts: after this review, newest first. */
export interface ReviewCursor {
  readonly createdAt: number;
  readonly repoId: number;
  readonly reviewId: number;
}

/** A group's ranks for the percentiles, read in the same statement as its count. */
type Ranks = {
  n: number;
  lo50: number | null;
  hi50: number | null;
  lo95: number | null;
  hi95: number | null;
};

/** `percentile_cont(p)` of `n` values, from the two that rank at `floor` and `ceil` of `p (n - 1)`. */
const percentile = (n: number, lo: number | null, hi: number | null, p: number) =>
  lo === null || hi === null
    ? null
    : interpolate(
        n,
        new Map([
          [Math.floor(p * (n - 1)) + 1, lo],
          [Math.ceil(p * (n - 1)) + 1, hi],
        ]),
        p,
      );

export class History extends Context.Service<
  History,
  {
    /**
     * The installation's live repos called any of `names`, as GitHub's names are: without regard
     * to ASCII case. Each repo once, by its id, under the name it is stored by, however `names`
     * spelled it, and however many of them did. Bounded by its input: the names go in runs
     * within `LIST_BYTES`, as one batch.
     */
    readonly reposCalled: (
      installationId: number,
      names: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<NamedRepo>, StoreError>;
    /**
     * The installation's exits, the latest projected first, paging by `id`: a page never skips
     * or repeats an exit, and one projected late shows at the top whatever its time.
     */
    readonly exits: (
      query: ExitQuery,
      now: number,
    ) => Effect.Effect<ReadonlyArray<ExitRecord>, StoreError>;
    /**
     * Each PR's last exit from the repo's queue in the installation, of those that left, by PR.
     * Bounded by its input: one row a PR at most, and `prs` within `LIST_BYTES`.
     */
    readonly lastExits: (
      installationId: number,
      repoId: number,
      prs: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyArray<ExitRecord>, StoreError>;
    /**
     * The repo's queue events in the installation as the projection holds them, newest first (by
     * the object's `seq`), of `pr` or of all, at most `limit`: what a repo whose object is not
     * asked shows of what its queue did.
     */
    readonly events: (
      installationId: number,
      repoId: number,
      pr: Option.Option<number>,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<ProjectedEvent>, StoreError>;
    /**
     * Each repo's of the slice, by name, then the slice's together, from `fromDays` ago to
     * `toDays` ago. The last row is there even with no exits, and counts every repo of the slice.
     * At most `MAX_GROUPS` repos, those with the most exits; `truncated` says others were left out.
     *
     * One snapshot: a first read finds the repos, then one batch reads their counts and every
     * percentile's ranks; if the repos changed between, it reads again (three times at most,
     * then fails). Cost: each repo's two ranks scan its merged exits in duration order, over all
     * retained, not just the window's: the time is the index's last column.
     */
    readonly exitStats: (
      installationId: number,
      slice: Slice,
      fromDays: number,
      toDays: number,
      now: number,
    ) => Effect.Effect<Grouped<ExitStats>, StoreError>;
    /**
     * Each author's in the last `days`, by login; the `MAX_GROUPS` with the most exits, one
     * snapshot, at the cost `exitStats` states. A deleted account's PRs count for none.
     *
     * Limits: a call is four statements and a batch of at most `MAX_GROUPS` + 1, the readable
     * repos narrowed first to those with an exit in the window; uncapped, the
     * reviewer measured 20,000 statements for 5,000 developers. Each group's statement counts and
     * ranks that author's merged exits of every retained day, not only the window's, so a
     * prolific author over 13 months costs what all their exits do.
     */
    readonly developerStats: (
      installationId: number,
      slice: Slice,
      days: number,
      now: number,
    ) => Effect.Effect<Grouped<DeveloperStats>, StoreError>;
    /** Of the PRs merged in the last `days`, in the order of `Steps.ALL`, one snapshot. */
    readonly stepStats: (
      installationId: number,
      slice: Slice,
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<StepStats>, StoreError>;
    /** The PRs merged on each of the last `days` UTC days, today last. One statement. */
    readonly mergedByDay: (
      installationId: number,
      slice: Slice,
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<number>, StoreError>;
    /**
     * The agent runs of the last `days`, summed per model, effort and task from the jobs'
     * metered spend (`runs`): what Rust's `spends` gave the dashboard's `llm_stats` to sum, which
     * the Rust read from the jobs' own events. With an author, only the runs on PRs that left the
     * queue: a PR's author is known from its exit. One statement. The `MAX_GROUPS` groups that
     * spent the most, `truncated` when there were more.
     */
    readonly spendStats: (
      installationId: number,
      slice: Slice,
      days: number,
      now: number,
    ) => Effect.Effect<Grouped<SpendStats>, StoreError>;
    /**
     * What the model proxy's record said of a job's calls, over every attempt of it written:
     * the calls a provider refused and those a model answered, as the refund rule reads them.
     * `None` while no attempt of it is written, which may be before its result is delivered.
     */
    readonly calls: (
      installationId: number,
      jobKey: string,
    ) => Effect.Effect<Option.Option<JobCalls>, StoreError>;
    /**
     * The installation's lanes of live repos, by repo name and trunk, up to `limit` (at most
     * `MAX_LANES`) after `after`: each header and its entries from one batch.
     */
    readonly lanes: (
      installationId: number,
      limit: number,
      after: Option.Option<LaneCursor>,
    ) => Effect.Effect<Page<SavedLane, LaneCursor>, StoreError>;
    /** The reviews made in the last `days`, newest first, a page at a time. */
    readonly reviewsSince: (
      installationId: number,
      days: number,
      now: number,
      limit: number,
      after: Option.Option<ReviewCursor>,
    ) => Effect.Effect<Page<ReviewFact, ReviewCursor>, StoreError>;
    /** Every review of the PRs first reviewed in the last `days`, newest first, a page at a time. */
    readonly reviewsOfPrsSince: (
      installationId: number,
      days: number,
      now: number,
      limit: number,
      after: Option.Option<ReviewCursor>,
    ) => Effect.Effect<Page<ReviewFact, ReviewCursor>, StoreError>;
    /**
     * `reviewStats` of the slice's PRs first reviewed in the last `days`, as one statement. The
     * author is ignored.
     */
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

      /**
       * The slice, on alias `e`, within the installation; and its author, if `authored`. `within`
       * is a list bound once per statement, as the CTE `within_ids` that `with` starts it with:
       * a statement that reads the slice several times binds the list once.
       */
      const sliced = (
        installationId: number,
        slice: Slice,
        o: { readonly authored?: boolean; readonly within?: boolean } = {},
      ) =>
        Effect.gen(function* () {
          yield* naturals({ installationId });
          const where: Array<Statement.Fragment> = [sql`e.installation_id = ${installationId}`];
          if (Option.isSome(slice.repoId)) where.push(sql`e.repo_id = ${slice.repoId.value}`);
          const within = o.within !== false && Option.isSome(slice.within);
          const json = Option.isSome(slice.within)
            ? yield* boundedList("repos", slice.within.value)
            : "[]";
          if (within) where.push(sql`e.repo_id IN (SELECT id FROM within_ids)`);
          if (o.authored !== false && Option.isSome(slice.author)) {
            where.push(sql`e.author_login = ${slice.author.value}`);
          }
          // Read once a statement: a statistic's ranks read their values once (`ranks`), and
          // the values read the list. Materialising the list too measured slower.
          const cte = sql`within_ids AS (SELECT value AS id FROM json_each(${within ? json : "[]"}))`;
          return {
            where: sql.and(where),
            /** `WITH within_ids …`, then `more` CTEs: what starts every statement of the slice. */
            with: (...more: ReadonlyArray<Statement.Fragment>) =>
              sql`WITH ${sql.join(", ", false)([cte, ...more])}`,
          };
        });

      /**
       * A group's count and the four values `percentile_cont(0.5)` and `(0.95)` read, as one
       * row: each rank by `LIMIT 1 OFFSET`, its offset counted in the same statement. `from` is
       * `FROM … WHERE …` over the values, `value` their column; it names the index that holds the
       * group's values in order (`INDEXED BY`), or SQLite reads the window by time. The values
       * are read once (`vals`, materialised): the count and the four ranks read them, not the
       * table, so a filter on a bound list of repos is tested once a row, not nine times.
       * `start` is the slice's `with`, which this adds `vals` to.
       */
      const ranks = (
        start: (...more: ReadonlyArray<Statement.Fragment>) => Statement.Fragment,
        from: Statement.Fragment,
        value: string,
      ) => {
        const v = sql.literal(value);
        const vals = sql`vals AS MATERIALIZED (SELECT ${v} AS v ${from} ORDER BY ${v})`;
        const pos = (p: number) => sql.literal(`${p} * (count(*) - 1)`);
        const floor = (p: number) => sql`(SELECT CAST(${pos(p)} AS INTEGER) FROM vals)`;
        const ceil = (p: number) =>
          sql`(SELECT CAST(${pos(p)} AS INTEGER) + (${pos(p)} > CAST(${pos(p)} AS INTEGER)) FROM vals)`;
        const at = (offset: Statement.Fragment) =>
          sql`(SELECT v FROM vals ORDER BY v LIMIT 1 OFFSET ${offset})`;
        return sql<Ranks>`${start(vals)} SELECT (SELECT count(*) FROM vals) AS n,
          ${at(floor(0.5))} AS lo50, ${at(ceil(0.5))} AS hi50,
          ${at(floor(0.95))} AS lo95, ${at(ceil(0.95))} AS hi95`;
      };

      const quantiles = (r: Ranks | undefined) =>
        r === undefined || r.n === 0
          ? { p50Secs: Option.none<number>(), p95Secs: Option.none<number>() }
          : {
              p50Secs: option(percentile(r.n, r.lo50, r.hi50, 0.5)),
              p95Secs: option(percentile(r.n, r.lo95, r.hi95, 0.95)),
            };

      /**
       * Reads `groups` (its first `MAX_GROUPS + 1` rows, the largest first), then, in one batch,
       * `groups` again, each group's `rank` statement and `extra`: one snapshot, as long as every
       * one of the first `MAX_GROUPS` groups the batch returns had its ranks read in it, by key;
       * their order may change. Otherwise it reads again with the batch's groups: three tries,
       * then a failure, rather than numbers from different moments.
       */
      const snapshot = <G extends { readonly g: string | number }>(
        groups: Statement.Statement<G>,
        rank: (g: G["g"]) => Statement.Statement<Ranks>,
        extra: ReadonlyArray<Statement.Statement<object>>,
      ) =>
        Effect.gen(function* () {
          let wanted: ReadonlyArray<G> = (yield* groups).slice(0, MAX_GROUPS);
          for (let attempt = 0; attempt < 3; attempt++) {
            const results = (yield* batch.run([
              groups,
              ...wanted.map((row) => rank(row.g)),
              ...extra,
            ])) as unknown as ReadonlyArray<ReadonlyArray<unknown>>;
            const again = results[0] as ReadonlyArray<G>;
            const ranked = new Map(
              wanted.map((row, i) => [row.g, results[1 + i]?.[0] as Ranks | undefined]),
            );
            const shown = again.slice(0, MAX_GROUPS);
            if (!shown.every((row) => ranked.has(row.g))) {
              wanted = shown;
              continue;
            }
            return {
              groups: shown,
              truncated: again.length > MAX_GROUPS,
              ranks: shown.map((row) => ranked.get(row.g)),
              extra: results.slice(1 + wanted.length),
            };
          }
          return yield* new StoreError({
            message: "the history changed under three reads of one statistic",
          });
        });

      const days = (args: Readonly<Record<string, number>>) => naturals(args);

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
        sql`prs AS MATERIALIZED (SELECT DISTINCT g.installation_id, g.repo_id, g.number
            FROM review_facts g INDEXED BY review_facts_by_created
            WHERE g.installation_id = ${installationId} AND g.created_at > ${since} AND ${scope}
              AND NOT EXISTS (SELECT 1 FROM review_facts o
                WHERE o.installation_id = g.installation_id AND o.repo_id = g.repo_id
                  AND o.number = g.number AND o.created_at <= ${since})),
          f AS MATERIALIZED (SELECT r.* FROM prs JOIN review_facts r
            ON r.installation_id = prs.installation_id
            AND r.repo_id = prs.repo_id AND r.number = prs.number)`;

      const REVIEW_COLUMNS = sql.literal(`f.repo_id, f.review_id, f.number, f.status, f.answered,
        f.waited_secs, f.findings, f.answers, f.created_at`);

      const reviewPage = (
        rows: ReadonlyArray<ReviewRowDb>,
        limit: number,
      ): Effect.Effect<Page<ReviewFact, ReviewCursor>, StoreError> =>
        Effect.gen(function* () {
          const facts = yield* Effect.forEach(rows.slice(0, limit), reviewFact);
          const last = rows[limit - 1];
          return {
            rows: facts,
            next:
              rows.length > limit && last !== undefined
                ? Option.some({
                    createdAt: last.created_at,
                    repoId: last.repo_id,
                    reviewId: last.review_id,
                  })
                : Option.none(),
          };
        });

      const reviewsAfter = (after: Option.Option<ReviewCursor>) =>
        Option.match(after, {
          onNone: () => sql`1 = 1`,
          onSome: (c) =>
            sql`(f.created_at, f.repo_id, f.review_id) < (${c.createdAt}, ${c.repoId}, ${c.reviewId})`,
        });

      return History.of({
        reposCalled: (installationId, names) =>
          Effect.gen(function* () {
            yield* naturals({ installationId });
            // SQLite's `lower` folds ASCII only, as this does: GitHub's names ignore ASCII case.
            const unique = [...new Set(names.map(asciiLower))];
            if (unique.length === 0) return [];
            const runs = chunksOf(unique, (n) => utf8Bytes(JSON.stringify(n)), LIST_BYTES);
            const results = (yield* batch.run(
              runs.map(
                (run) => sql<{
                  repo_id: number;
                  name: string;
                  is_on: number;
                }>`SELECT repo_id, name, (${sql.literal(ON)}) AS is_on FROM repos
                  WHERE installation_id = ${installationId} AND gone_at IS NULL
                    AND lower(name) IN (SELECT value FROM json_each(${JSON.stringify(run)}))`,
              ),
            )) as unknown as ReadonlyArray<
              ReadonlyArray<{ repo_id: number; name: string; is_on: number }>
            >;
            const byId = new Map<number, NamedRepo>();
            for (const r of results.flat()) {
              byId.set(r.repo_id, { repoId: r.repo_id, name: r.name, on: r.is_on === 1 });
            }
            return [...byId.values()];
          }).pipe(wrap("read repos by name, ignoring case")),
        exits: (q, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            yield* pageSize(q.limit);
            if (Option.isSome(q.days)) yield* naturals({ days: q.days.value });
            if (Option.isSome(q.before)) yield* naturals({ before: q.before.value });
            const s = yield* sliced(q.installationId, q.slice);
            const where = [s.where];
            if (q.outcomes.length > 0) {
              const json = yield* boundedList("outcomes", q.outcomes);
              where.push(sql`e.outcome IN (SELECT value FROM json_each(${json}))`);
            }
            if (Option.isSome(q.days)) where.push(sql`e.at > ${now - q.days.value * DAY_MS}`);
            if (Option.isSome(q.before)) where.push(sql`e.id < ${q.before.value}`);
            if (Option.isSome(q.pr)) where.push(sql`e.pr = ${q.pr.value}`);
            const rows = yield* sql<ExitRowDb>`${s.with()} SELECT ${sql.literal(EXIT_COLUMNS)}
              FROM exits e ${sql.literal(NAMED)} WHERE ${sql.and(where)}
              ORDER BY e.id DESC LIMIT ${q.limit}`;
            return yield* Effect.forEach(rows, exitRecord);
          }).pipe(wrap("read exits")),
        events: (installationId, repoId, pr, limit) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, repoId });
            yield* pageSize(limit);
            if (Option.isSome(pr)) yield* naturals({ pr: pr.value });
            const forPr = Option.match(pr, {
              onNone: () => sql``,
              onSome: (n) => sql`AND pr = ${n}`,
            });
            const rows = yield* sql<{ pr: number; at: number; kind: string; message: string }>`
              SELECT pr, at, kind, message FROM events
              WHERE installation_id = ${installationId} AND repo_id = ${repoId} ${forPr}
              ORDER BY seq DESC LIMIT ${limit}`;
            return rows.map((r) => ({ pr: r.pr, at: iso(r.at), kind: r.kind, message: r.message }));
          }).pipe(wrap("read events")),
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
            const sl = yield* sliced(installationId, slice);
            const window = sql`e.at > ${now - fromDays * DAY_MS} AND e.at <= ${now - toDays * DAY_MS}`;
            const where = sql`${sl.where} AND ${window}`;
            // A repo's own ranks need no `within`: the repo came from the filtered groups.
            const mine = yield* sliced(installationId, slice, { within: false });
            const counts = sql.literal(`sum(e.outcome = 'merged') AS merged,
              sum(e.outcome = 'ejected') AS ejected,
              sum(e.outcome IN ${REMOVED}) AS removed`);
            const merged = sql`e.outcome = 'merged' AND e.duration_secs IS NOT NULL`;
            const s = yield* snapshot(
              sql<{
                g: number;
                name: string;
                merged: number;
                ejected: number;
                removed: number;
              }>`${sl.with()} SELECT e.repo_id AS g, r.name, ${counts}
                FROM exits e ${sql.literal(NAMED)} WHERE ${where}
                GROUP BY e.repo_id ORDER BY count(*) DESC, e.repo_id LIMIT ${MAX_GROUPS + 1}`,
              (g) =>
                ranks(
                  mine.with,
                  sql`FROM exits e INDEXED BY exits_merged_by_repo
                  WHERE ${mine.where} AND ${window} AND ${merged} AND e.repo_id = ${g}`,
                  "e.duration_secs",
                ),
              [
                sql<{ merged: number | null; ejected: number | null; removed: number | null }>`
                  ${sl.with()} SELECT ${counts} FROM exits e WHERE ${where}`,
                ranks(
                  sl.with,
                  sql`FROM exits e INDEXED BY exits_merged WHERE ${where} AND ${merged}`,
                  "e.duration_secs",
                ),
              ],
            );
            const [totals, all] = s.extra as unknown as [
              ReadonlyArray<{
                merged: number | null;
                ejected: number | null;
                removed: number | null;
              }>,
              ReadonlyArray<Ranks>,
            ];
            const repos = s.groups
              .map((g, i) => ({
                repo: Option.some({ repoId: g.g, name: g.name }),
                merged: g.merged,
                ejected: g.ejected,
                removed: g.removed,
                ...quantiles(s.ranks[i]),
              }))
              .sort((a, b) => {
                const x = Option.getOrThrow(a.repo);
                const y = Option.getOrThrow(b.repo);
                return x.name < y.name ? -1 : x.name > y.name ? 1 : x.repoId - y.repoId;
              });
            const t = totals[0];
            return {
              rows: [
                ...repos,
                {
                  repo: Option.none(),
                  merged: t?.merged ?? 0,
                  ejected: t?.ejected ?? 0,
                  removed: t?.removed ?? 0,
                  ...quantiles(all[0]),
                },
              ],
              truncated: s.truncated,
            };
          }).pipe(wrap("read exit stats")),
        developerStats: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            // Each author's ranks bind the slice's repos: first narrow them to those with an
            // exit of the window, so up to `MAX_GROUPS` + 1 statements bind no more than that.
            const narrowed: Slice = yield* Option.match(slice.within, {
              onNone: () => Effect.succeed(slice),
              onSome: () =>
                Effect.gen(function* () {
                  const all = yield* sliced(installationId, slice);
                  const active = yield* sql<{ id: number }>`${all.with()} SELECT DISTINCT
                      e.repo_id AS id FROM exits e WHERE ${all.where}
                      AND e.author_login IS NOT NULL AND e.at > ${now - n * DAY_MS}`;
                  return { ...slice, within: Option.some(active.map((r) => r.id)) };
                }),
            });
            const sl = yield* sliced(installationId, narrowed);
            const where = sql`${sl.where}
              AND e.author_login IS NOT NULL AND e.at > ${now - n * DAY_MS}`;
            const s = yield* snapshot(
              sql<{
                g: string;
                author: string;
                merged: number;
                ejected: number;
                removed: number;
              }>`${sl.with(sql`g AS (SELECT e.author_login AS g, max(e.id) AS last, count(*) AS total,
                  sum(e.outcome = 'merged') AS merged, sum(e.outcome = 'ejected') AS ejected,
                  sum(e.outcome IN ${sql.literal(REMOVED)}) AS removed
                FROM exits e WHERE ${where} GROUP BY e.author_login
                ORDER BY total DESC, e.author_login LIMIT ${MAX_GROUPS + 1})`)}
              SELECT g.g, json_extract(x.summary, '$.author') AS author, g.merged, g.ejected,
                g.removed
              FROM g JOIN exits x ON x.id = g.last ORDER BY g.total DESC, g.g`,
              (g) =>
                ranks(
                  sl.with,
                  sql`FROM exits e INDEXED BY exits_merged_by_author WHERE ${where}
                    AND e.outcome = 'merged' AND e.duration_secs IS NOT NULL
                    AND e.author_login = ${g}`,
                  "e.duration_secs",
                ),
              [],
            );
            const rows = yield* Effect.forEach(s.groups, (g, i) =>
              Effect.map(decodePerson(g.author), (author) => ({
                login: g.g,
                stats: {
                  author,
                  merged: g.merged,
                  ejected: g.ejected,
                  removed: g.removed,
                  ...quantiles(s.ranks[i]),
                },
              })),
            );
            rows.sort((a, b) => (a.login < b.login ? -1 : a.login > b.login ? 1 : 0));
            return { rows: rows.map((r) => r.stats), truncated: s.truncated };
          }).pipe(wrap("read developer stats")),
        stepStats: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            // `exit_steps` holds merged exits' only, with their time and author: as `e`.
            const sl = yield* sliced(installationId, slice);
            const where = sql`${sl.where} AND e.at > ${now - n * DAY_MS}`;
            // The steps are fixed: one batch, the means and every step's ranks, one snapshot.
            const [means, ...byStep] = (yield* batch.run([
              sql<{ g: string; mean: number }>`${sl.with()} SELECT e.step AS g,
                avg(e.secs) AS mean FROM exit_steps e WHERE ${where} GROUP BY e.step`,
              ...Steps.ALL.map((step) =>
                ranks(
                  sl.with,
                  sql`FROM exit_steps e INDEXED BY exit_steps_by_step
                    WHERE ${where} AND e.step = ${step}`,
                  "e.secs",
                ),
              ),
            ])) as unknown as [
              ReadonlyArray<{ g: string; mean: number }>,
              ...Array<ReadonlyArray<Ranks>>,
            ];
            const mean = new Map(means.map((m) => [m.g, m.mean]));
            return Steps.ALL.flatMap((step, i) => {
              const m = mean.get(step);
              const r = byStep[i]?.[0];
              if (m === undefined || r === undefined || r.n === 0) return [];
              const q = quantiles(r);
              return [
                {
                  step,
                  meanSecs: m,
                  p50Secs: Option.getOrElse(q.p50Secs, () => 0),
                  p95Secs: Option.getOrElse(q.p95Secs, () => 0),
                },
              ];
            });
          }).pipe(wrap("read step stats")),
        mergedByDay: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            if (n > MAX_DAYS) {
              return yield* new StoreError({ message: `${n} days pass the ${MAX_DAYS} kept` });
            }
            if (n === 0) return [];
            const sl = yield* sliced(installationId, slice);
            const today = Math.floor(now / DAY_MS) * DAY_MS;
            const from = today - (n - 1) * DAY_MS;
            const rows = yield* sql<{ day: number; merged: number }>`${sl.with()} SELECT
                CAST((e.at - ${from}) / ${sql.literal(String(DAY_MS))} AS INTEGER) AS day,
                count(*) AS merged
              FROM exits e WHERE ${sl.where}
                AND e.outcome = 'merged' AND e.at >= ${from} AND e.at < ${today + DAY_MS}
              GROUP BY day`;
            const counts = Array.from({ length: n }, () => 0);
            for (const r of rows) counts[r.day] = r.merged;
            return counts;
          }).pipe(wrap("read merged by day")),
        spendStats: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            const sl = yield* sliced(installationId, slice, { authored: false });
            const where = [sl.where];
            if (Option.isSome(slice.author)) {
              where.push(sql`EXISTS (SELECT 1 FROM exits x
                WHERE x.installation_id = e.installation_id AND x.repo_id = e.repo_id
                  AND x.pr = e.pr AND x.author_login = ${slice.author.value})`);
            }
            // What is listed, ordered, counted and summed as spend reads the meter's own fields:
            // a job is listed once the meter shows work (an amount spent, or a model's answer); the
            // groups kept, `MAX_GROUPS` of them, are those that spent the most (dollars, then
            // weighted tokens, then jobs), by model, effort and task; the cost sums the dollars,
            // and a job counted in tokens is unpriced. The jobs' own counts are shown only: each
            // listed job is at least the one run the meter proves, and its runs beyond that, its
            // failures and its turns are what its events said. Summed as floats (`total`), as
            // nothing a job says may overflow a statement.
            const rows = yield* sql<{
              model: string | null;
              effort: string | null;
              task: Spend.SpendTask;
              runs: number;
              failed: number;
              turns: number;
              cost: number;
              unpriced: number;
              first: number;
              rk: number;
            }>`${sl.with()} SELECT * FROM (
                SELECT e.model, e.effort, e.task, total(max(e.shown_runs, 1)) AS runs,
                  total(e.shown_failed) AS failed, total(e.shown_turns) AS turns,
                  total(CASE WHEN e.unit = 'tokens' THEN NULL ELSE e.amount END) AS cost,
                  total(CASE WHEN e.unit = 'tokens' THEN max(e.shown_runs, 1) ELSE 0 END)
                    AS unpriced,
                  min(e.id) AS first,
                  row_number() OVER (ORDER BY
                    total(CASE WHEN e.unit = 'tokens' THEN NULL ELSE e.amount END) DESC,
                    total(CASE WHEN e.unit = 'tokens' THEN e.amount ELSE 0 END) DESC,
                    count(*) DESC, e.model, e.effort, e.task) AS rk
                FROM runs e WHERE ${sql.and(where)}
                  AND (e.amount > 0 OR e.responses > 0)
                  AND e.at > ${now - n * DAY_MS}
                GROUP BY e.model, e.effort, e.task)
              WHERE rk <= ${MAX_GROUPS + 1} ORDER BY model, effort, task`;
            const kept = rows.filter((r) => r.rk <= MAX_GROUPS);
            return {
              rows: kept.map((r) => ({
                model: option(r.model),
                effort: option(r.effort),
                task: r.task,
                runs: r.runs,
                failed: r.failed,
                turns: r.turns,
                costUsd: r.cost,
                unpriced: r.unpriced,
                first: r.first,
              })),
              truncated: rows.length > MAX_GROUPS,
            };
          }).pipe(wrap("read spend stats")),
        calls: (installationId, jobKey) =>
          Effect.gen(function* () {
            yield* naturals({ installationId });
            const [row] = yield* sql<{ attempts: number; refusals: number; responses: number }>`
              SELECT count(*) AS attempts, total(refusals) AS refusals,
                total(responses) AS responses
              FROM runs WHERE installation_id = ${installationId} AND job_key = ${jobKey}`;
            return row === undefined || row.attempts === 0
              ? Option.none()
              : Option.some({ refusals: row.refusals, responses: row.responses });
          }).pipe(wrap("read a job's calls")),
        lanes: (installationId, limit, after) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, limit });
            if (limit < 1 || limit > MAX_LANES) {
              return yield* new StoreError({
                message: `a page of ${limit} lanes: 1 to ${MAX_LANES}`,
              });
            }
            const past = Option.match(after, {
              onNone: () => sql`1 = 1`,
              onSome: (c) => sql`(r.name, l.trunk) > (${c.repo}, ${c.trunk})`,
            });
            // The page's lanes: live repos', not deleted. The headers read one more, to know of
            // a next page; the entries only the page's.
            const page = (n: number) => sql`SELECT l.repo_id, r.name, l.trunk, l.header, l.version
              FROM lane_views l JOIN repos r ON r.installation_id = l.installation_id
                AND r.repo_id = l.repo_id AND r.gone_at IS NULL
              WHERE l.installation_id = ${installationId} AND l.header IS NOT NULL AND ${past}
              ORDER BY r.name, l.trunk LIMIT ${n}`;
            const [headers, entries] = yield* batch.run([
              sql<{
                repo_id: number;
                name: string;
                trunk: string;
                header: string;
                version: number;
              }>`${page(limit + 1)}`,
              sql<{ repo_id: number; trunk: string; entry: string }>`SELECT x.repo_id, x.trunk,
                  x.entry
                FROM (${page(limit)}) p JOIN lane_entries x ON x.installation_id = ${installationId}
                  AND x.repo_id = p.repo_id AND x.trunk = p.trunk AND x.version = p.version
                ORDER BY x.repo_id, x.trunk, x.position`,
            ]);
            const of = new Map<string, Array<unknown>>();
            for (const e of entries) {
              const key = `${e.repo_id}\u0000${e.trunk}`;
              let list = of.get(key);
              if (list === undefined) {
                list = [];
                of.set(key, list);
              }
              list.push(JSON.parse(e.entry));
            }
            const kept = headers.slice(0, limit);
            const lanes = yield* Effect.forEach(kept, (h) =>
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
            const last = kept.at(-1);
            return {
              rows: lanes,
              next:
                headers.length > limit && last !== undefined
                  ? Option.some({ repo: last.name, trunk: last.trunk })
                  : Option.none(),
            };
          }).pipe(wrap("read lanes")),
        reviewsSince: (installationId, n, now, limit, after) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            yield* pageSize(limit);
            const rows = yield* sql<ReviewRowDb>`SELECT ${REVIEW_COLUMNS} FROM review_facts f
              WHERE f.installation_id = ${installationId} AND f.created_at > ${now - n * DAY_MS}
                AND ${reviewsAfter(after)}
              ORDER BY f.created_at DESC, f.repo_id DESC, f.review_id DESC LIMIT ${limit + 1}`;
            return yield* reviewPage(rows, limit);
          }).pipe(wrap("read reviews")),
        reviewsOfPrsSince: (installationId, n, now, limit, after) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            yield* pageSize(limit);
            const rows = yield* sql<ReviewRowDb>`WITH ${ofPrsFirstReviewedSince(
              installationId,
              now - n * DAY_MS,
              sql`1 = 1`,
            )}
              SELECT ${REVIEW_COLUMNS} FROM f WHERE ${reviewsAfter(after)}
              ORDER BY f.created_at DESC, f.repo_id DESC, f.review_id DESC LIMIT ${limit + 1}`;
            return yield* reviewPage(rows, limit);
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
            // Each PR's reviews up to its first approval, `included`, evaluated once.
            const [s] = yield* sql<{
              prs: number;
              passed: number | null;
              first_review: number | null;
              one_round: number | null;
              five_plus: number | null;
              total: number | null;
              asked_prs: number | null;
              answered: number | null;
              outcomes: string | null;
              wait: number | null;
            }>`WITH ${ofPrsFirstReviewedSince(
              installationId,
              now - n * DAY_MS,
              sql`${scope} AND ${within}`,
            )},
              cut AS MATERIALIZED (SELECT repo_id, number,
                  min(CASE WHEN status = 'approved' THEN review_id END) AS approved
                FROM f GROUP BY repo_id, number),
              included AS MATERIALIZED (SELECT f.*, cut.approved FROM f
                JOIN cut USING (repo_id, number)
                WHERE cut.approved IS NULL OR f.review_id <= cut.approved),
              per_pr AS MATERIALIZED (SELECT approved IS NOT NULL AS passed,
                  sum(status IN ('changes', 'asks', 'failed')) + 1 AS n,
                  max(status IN ('asks', 'failed') OR answered = 1) AS asked,
                  sum(answered) AS answered
                FROM included GROUP BY repo_id, number),
              waits AS (SELECT waited_secs AS w,
                  row_number() OVER (ORDER BY waited_secs) - 1 AS i, count(*) OVER () AS c
                FROM included WHERE waited_secs IS NOT NULL)
              SELECT count(*) AS prs, sum(passed) AS passed,
                sum(passed AND n = 1) AS first_review, sum(passed AND n <= 2) AS one_round,
                sum(passed AND n >= 5) AS five_plus,
                sum(CASE WHEN passed THEN n ELSE 0 END) AS total,
                sum(asked) AS asked_prs, sum(answered) AS answered,
                (SELECT json_group_object(coalesce(outcome, 'open'), k) FROM (
                  SELECT json_extract(j.value, '$.outcome') AS outcome, count(*) AS k
                  FROM included, json_each(included.findings) j
                  WHERE json_extract(j.value, '$.lean') = 'change'
                    AND (json_extract(j.value, '$.sentBack') OR json_extract(j.value, '$.withdrawn')
                      OR json_extract(j.value, '$.asked'))
                  GROUP BY outcome)) AS outcomes,
                (SELECT w FROM waits WHERE i = c / 2) AS wait
              FROM per_pr`;
            const changes = { fixed: 0, wrong: 0, intended: 0, dismissed: 0, open: 0 };
            for (const [k, v] of Object.entries(
              JSON.parse(s?.outcomes ?? "{}") as Record<string, number>,
            )) {
              if (k in changes) changes[k as keyof typeof changes] += v;
            }
            const prs = s?.prs ?? 0;
            const passed = s?.passed ?? 0;
            return {
              days: n,
              prs,
              changes,
              rounds: {
                passed,
                firstReview: s?.first_review ?? 0,
                oneRound: s?.one_round ?? 0,
                fivePlus: s?.five_plus ?? 0,
                meanReviews: passed > 0 ? Option.some((s?.total ?? 0) / passed) : Option.none(),
                notPassed: prs - passed,
              },
              humans: {
                askedPrs: s?.asked_prs ?? 0,
                answered: s?.answered ?? 0,
                waitP50Secs: option(s?.wait),
              },
            } satisfies ReviewStats;
          }).pipe(wrap("read review stats")),
      });
    }),
  );
}
