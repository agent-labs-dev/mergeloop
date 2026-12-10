// The dashboard's reads of a workspace's history, over the projections. Ported from `exits`,
// `last_exits`, `exit_stats`, `developer_stats`, `step_stats`, `merged_by_day`, `spends` and
// `lanes` of `Store`, and `reviews_since`, `reviews_of_prs_since` of `ReviewStore`, with the
// review statistics of `crates/web/src/review_stats.rs`.
//
// Exits and events have no workspace-wide id: each repository numbers its own. Lists run newest
// first by (`at`, `repo_id`, `seq`), and a page continues from that triple.
import { Lane, ReviewStatus, Spend, Steps } from "@mergeloop/core";
import { type StoreError, wrap } from "@mergeloop/store/errors";
import { DAY_MS, decodeJson, integers, iso, naturals, option } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { ascending, mean, percentileCont } from "./internal.ts";
import { type AnswerFact, AnswerFacts, type FindingFact, FindingFacts } from "./Projection.ts";

/** Which PRs a read counts: one repo's or every repo's, one author's or everyone's. */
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

/** Where an exit sits in a list, newest first: the cursor for the next page. */
export interface ExitCursor {
  readonly at: number;
  readonly repoId: number;
  readonly seq: number;
}

/** A time a PR left the queue: how, and the PR as it was then. */
export interface ExitRecord {
  readonly cursor: ExitCursor;
  readonly repoId: number;
  /** As GitHub calls the repo now. */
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

/** Which exits to list, the newest first. */
export interface ExitQuery {
  readonly installationId: number;
  readonly slice: Slice;
  /** Outcomes to keep, compared exactly. Empty keeps all. */
  readonly outcomes: ReadonlyArray<string>;
  /** Only exits from the last `days`. `None` takes them all. */
  readonly days: Option.Option<number>;
  /** Only exits after this one, in the list's order. */
  readonly before: Option.Option<ExitCursor>;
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

const REMOVED = ["dequeued", "cancelled", "merged-outside"];

type ExitRowDb = {
  repo_id: number;
  name: string;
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
const decodeLane = decodeJson(Lane.Lane, "lane");
const decodePerson = decodeJson(Lane.Person, "author");
const decodeFindings = decodeJson(FindingFacts, "findings");
const decodeAnswers = decodeJson(AnswerFacts, "answers");
const decodeStatus = decodeJson(ReviewStatus.ReviewStatus, "review status");

const EXIT_COLUMNS = `e.repo_id, r.name, e.seq, e.trunk, e.pr, e.outcome, e.detail, e.summary,
  e.enqueued_at, e.steps, e.head, e.at`;

const exitRecord = (row: ExitRowDb): Effect.Effect<ExitRecord, StoreError> =>
  Effect.gen(function* () {
    const steps = row.steps === null ? Option.none() : Option.some(yield* decodeSteps(row.steps));
    return {
      cursor: { at: row.at, repoId: row.repo_id, seq: row.seq },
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

const reviewFact = (row: ReviewRowDb): Effect.Effect<ReviewFact, StoreError> =>
  Effect.gen(function* () {
    return {
      repoId: row.repo_id,
      reviewId: row.review_id,
      number: row.number,
      status: yield* decodeStatus(JSON.stringify(row.status)),
      answered: row.answered === 1,
      waitedSecs: option(row.waited_secs),
      findings: yield* decodeFindings(row.findings),
      answers: yield* decodeAnswers(row.answers),
      createdAt: iso(row.created_at),
    };
  });

/** Code point order, as `@mergeloop/store` sorts: a choice, not Postgres's locale collation. */
const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Tally {
  merged: number;
  ejected: number;
  removed: number;
  durations: Array<number>;
}

const tally = (): Tally => ({ merged: 0, ejected: 0, removed: 0, durations: [] });

const count = (t: Tally, outcome: string, duration: number | null) => {
  if (outcome === "merged") {
    t.merged++;
    // `percentile_cont` skips NULLs: a merged exit that never joined has no time.
    if (duration !== null) t.durations.push(duration);
  } else if (outcome === "ejected") t.ejected++;
  else if (REMOVED.includes(outcome)) t.removed++;
};

const percentiles = (durations: ReadonlyArray<number>) => {
  const sorted = ascending(durations);
  return {
    p50Secs: option(percentileCont(sorted, 0.5)),
    p95Secs: option(percentileCont(sorted, 0.95)),
  };
};

/** Rust's `review_stats`: a PR's reviews count up to its first approval. */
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
    if (j.lean === "change" && (j.sentBack || j.withdrawn || j.asked)) {
      changes[j.outcome ?? "open"]++;
    }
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
    let n = 0;
    let passed: number | undefined;
    for (const r of of) {
      if (r.status === "approved") {
        passed = n + 1;
        break;
      }
      if (r.status === "changes" || r.status === "asks" || r.status === "failed") n++;
    }
    if (passed === undefined) {
      rounds.notPassed++;
      continue;
    }
    rounds.passed++;
    total += passed;
    if (passed === 1) rounds.firstReview++;
    if (passed <= 2) rounds.oneRound++;
    if (passed >= 5) rounds.fivePlus++;
  }
  if (rounds.passed > 0) rounds.meanReviews = Option.some(total / rounds.passed);
  const asked = (r: ReviewFact) => ReviewStatus.waitsOnAHuman(r.status) || r.answered;
  const waits = ascending(prs.flat().flatMap((r) => Option.toArray(r.waitedSecs)));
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
    readonly exits: (
      query: ExitQuery,
      now: number,
    ) => Effect.Effect<ReadonlyArray<ExitRecord>, StoreError>;
    /** Each PR's last exit from the repo's queue, of those that left, by PR. */
    readonly lastExits: (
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
     * The agent runs of the last `days`, oldest first. With an author, only the runs on PRs
     * that left the queue: a PR's author is known from its exit.
     */
    readonly spends: (
      installationId: number,
      slice: Slice,
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<Spend.Spend>, StoreError>;
    /** The workspace's lanes, by repo name and trunk. */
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

      /** The slice's repos, on alias `e` joined to `repos r`; and its author, if `authored`. */
      const sliced = (installationId: number, slice: Slice, authored = true) => {
        const where: Array<Statement.Fragment> = [sql`r.installation_id = ${installationId}`];
        if (Option.isSome(slice.repoId)) where.push(sql`e.repo_id = ${slice.repoId.value}`);
        if (Option.isSome(slice.within)) {
          where.push(
            sql`e.repo_id IN (SELECT value FROM json_each(${JSON.stringify(slice.within.value)}))`,
          );
        }
        if (authored && Option.isSome(slice.author)) {
          where.push(sql`e.author_login = ${slice.author.value}`);
        }
        return where;
      };

      const days = (args: Readonly<Record<string, number>>) => naturals(args);

      const reviewsWhere = (installationId: number, extra: Statement.Fragment) =>
        sql<ReviewRowDb>`SELECT f.repo_id, f.review_id, f.number, f.status, f.answered,
            f.waited_secs, f.findings, f.answers, f.created_at
          FROM review_facts f JOIN repos r ON r.repo_id = f.repo_id
          WHERE r.installation_id = ${installationId} AND ${extra}
          ORDER BY f.created_at DESC, f.repo_id DESC, f.review_id DESC`.pipe(
          Effect.flatMap((rows) => Effect.forEach(rows, reviewFact)),
        );

      const reviewsOfPrsSince = (installationId: number, n: number, now: number) =>
        Effect.gen(function* () {
          yield* days({ days: n, now });
          return yield* reviewsWhere(
            installationId,
            sql`(f.repo_id, f.number) IN (
              SELECT g.repo_id, g.number FROM review_facts g JOIN repos q ON q.repo_id = g.repo_id
              WHERE q.installation_id = ${installationId}
              GROUP BY g.repo_id, g.number HAVING min(g.created_at) > ${now - n * DAY_MS})`,
          );
        }).pipe(wrap("read reviews of PRs"));

      return History.of({
        exits: (q, now) =>
          Effect.gen(function* () {
            yield* naturals({ now, limit: q.limit });
            if (Option.isSome(q.days)) yield* naturals({ days: q.days.value });
            if (Option.isSome(q.before)) {
              yield* integers({ ...q.before.value });
            }
            const where = sliced(q.installationId, q.slice);
            if (q.outcomes.length > 0) {
              where.push(
                sql`e.outcome IN (SELECT value FROM json_each(${JSON.stringify(q.outcomes)}))`,
              );
            }
            if (Option.isSome(q.days)) where.push(sql`e.at > ${now - q.days.value * DAY_MS}`);
            if (Option.isSome(q.before)) {
              const b = q.before.value;
              where.push(sql`(e.at, e.repo_id, e.seq) < (${b.at}, ${b.repoId}, ${b.seq})`);
            }
            if (Option.isSome(q.pr)) where.push(sql`e.pr = ${q.pr.value}`);
            const rows = yield* sql<ExitRowDb>`SELECT ${sql.literal(EXIT_COLUMNS)}
              FROM exits e JOIN repos r ON r.repo_id = e.repo_id
              WHERE ${sql.and(where)}
              ORDER BY e.at DESC, e.repo_id DESC, e.seq DESC LIMIT ${q.limit}`;
            return yield* Effect.forEach(rows, exitRecord);
          }).pipe(wrap("read exits")),
        lastExits: (repoId, prs) =>
          sql<ExitRowDb>`SELECT ${sql.literal(EXIT_COLUMNS)}
            FROM exits e JOIN repos r ON r.repo_id = e.repo_id
            WHERE e.repo_id = ${repoId} AND e.seq IN (
              SELECT max(seq) FROM exits
              WHERE repo_id = ${repoId} AND pr IN (SELECT value FROM json_each(${JSON.stringify(prs)}))
              GROUP BY pr)
            ORDER BY e.pr`.pipe(
            Effect.flatMap((rows) => Effect.forEach(rows, exitRecord)),
            wrap("read last exits"),
          ),
        exitStats: (installationId, slice, fromDays, toDays, now) =>
          Effect.gen(function* () {
            yield* days({ fromDays, toDays, now });
            const rows = yield* sql<{
              repo_id: number;
              name: string;
              outcome: string;
              duration_secs: number | null;
            }>`SELECT e.repo_id, r.name, e.outcome, e.duration_secs
              FROM exits e JOIN repos r ON r.repo_id = e.repo_id
              WHERE ${sql.and(sliced(installationId, slice))}
                AND e.at > ${now - fromDays * DAY_MS} AND e.at <= ${now - toDays * DAY_MS}`;
            const repos = new Map<number, { label: RepoLabel; t: Tally }>();
            const all = tally();
            for (const row of rows) {
              let repo = repos.get(row.repo_id);
              if (repo === undefined) {
                repo = { label: { repoId: row.repo_id, name: row.name }, t: tally() };
                repos.set(row.repo_id, repo);
              }
              count(repo.t, row.outcome, row.duration_secs);
              count(all, row.outcome, row.duration_secs);
            }
            const stats = (repo: Option.Option<RepoLabel>, t: Tally): ExitStats => ({
              repo,
              merged: t.merged,
              ejected: t.ejected,
              removed: t.removed,
              ...percentiles(t.durations),
            });
            return [
              ...[...repos.values()]
                .sort(
                  (a, b) =>
                    byCodePoint(a.label.name, b.label.name) || a.label.repoId - b.label.repoId,
                )
                .map((r) => stats(Option.some(r.label), r.t)),
              stats(Option.none(), all),
            ];
          }).pipe(wrap("read exit stats")),
        developerStats: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            const rows = yield* sql<{
              author_login: string;
              author: string;
              outcome: string;
              duration_secs: number | null;
            }>`SELECT e.author_login, json_extract(e.summary, '$.author') AS author, e.outcome,
                e.duration_secs
              FROM exits e JOIN repos r ON r.repo_id = e.repo_id
              WHERE ${sql.and(sliced(installationId, slice))} AND e.author_login IS NOT NULL
                AND e.at > ${now - n * DAY_MS}
              ORDER BY e.at DESC, e.repo_id DESC, e.seq DESC`;
            const devs = new Map<string, { author: string; t: Tally }>();
            for (const row of rows) {
              let dev = devs.get(row.author_login);
              if (dev === undefined) {
                dev = { author: row.author, t: tally() };
                devs.set(row.author_login, dev);
              }
              count(dev.t, row.outcome, row.duration_secs);
            }
            return yield* Effect.forEach(
              [...devs.entries()].sort(([a], [b]) => byCodePoint(a, b)),
              ([, d]) =>
                Effect.map(decodePerson(d.author), (author) => ({
                  author,
                  merged: d.t.merged,
                  ejected: d.t.ejected,
                  removed: d.t.removed,
                  ...percentiles(d.t.durations),
                })),
            );
          }).pipe(wrap("read developer stats")),
        stepStats: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            const rows = yield* sql<{ step: string; secs: number }>`SELECT s.step, s.secs
              FROM exit_steps s
                JOIN exits e ON e.repo_id = s.repo_id AND e.seq = s.seq
                JOIN repos r ON r.repo_id = e.repo_id
              WHERE ${sql.and(sliced(installationId, slice))} AND e.outcome = 'merged'
                AND e.at > ${now - n * DAY_MS}`;
            const by = new Map<string, Array<number>>();
            for (const row of rows) by.set(row.step, [...(by.get(row.step) ?? []), row.secs]);
            return Steps.ALL.flatMap((step) => {
              const values = by.get(step);
              if (values === undefined) return [];
              const sorted = ascending(values);
              return [
                {
                  step,
                  meanSecs: mean(sorted) ?? 0,
                  p50Secs: percentileCont(sorted, 0.5) ?? 0,
                  p95Secs: percentileCont(sorted, 0.95) ?? 0,
                },
              ];
            });
          }).pipe(wrap("read step stats")),
        mergedByDay: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            if (n === 0) return [];
            const today = Math.floor(now / DAY_MS) * DAY_MS;
            const from = today - (n - 1) * DAY_MS;
            const rows = yield* sql<{ at: number }>`SELECT e.at
              FROM exits e JOIN repos r ON r.repo_id = e.repo_id
              WHERE ${sql.and(sliced(installationId, slice))} AND e.outcome = 'merged'
                AND e.at >= ${from} AND e.at < ${today + DAY_MS}`;
            const counts = Array.from({ length: n }, () => 0);
            for (const row of rows) {
              const i = Math.floor((row.at - from) / DAY_MS);
              counts[i] = (counts[i] ?? 0) + 1;
            }
            return counts;
          }).pipe(wrap("read merged by day")),
        spends: (installationId, slice, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            const where = sliced(installationId, slice, false);
            if (Option.isSome(slice.author)) {
              where.push(sql`EXISTS (SELECT 1 FROM exits x
                WHERE x.repo_id = e.repo_id AND x.pr = e.pr
                  AND x.author_login = ${slice.author.value})`);
            }
            const rows = yield* sql<{ kind: string; message: string }>`SELECT e.kind, e.message
              FROM events e JOIN repos r ON r.repo_id = e.repo_id
              WHERE ${sql.and(where)}
                AND e.kind IN (SELECT value FROM json_each(${JSON.stringify(Spend.eventKinds())}))
                AND e.at > ${now - n * DAY_MS}
              ORDER BY e.at, e.repo_id, e.seq`;
            return rows.flatMap((r) => Option.toArray(Spend.parse(r.kind, r.message)));
          }).pipe(wrap("read spends")),
        lanes: (installationId) =>
          sql<{
            repo_id: number;
            name: string;
            trunk: string;
            lane: string;
            version: number;
          }>`SELECT l.repo_id, r.name, l.trunk, l.lane, l.version
            FROM lane_views l JOIN repos r ON r.repo_id = l.repo_id
            WHERE r.installation_id = ${installationId} AND l.lane IS NOT NULL
            ORDER BY r.name, l.trunk`.pipe(
            Effect.flatMap((rows) =>
              Effect.forEach(rows, (row) =>
                Effect.map(decodeLane(row.lane), (lane) => ({
                  repoId: row.repo_id,
                  repo: row.name,
                  trunk: row.trunk,
                  lane,
                  version: row.version,
                })),
              ),
            ),
            wrap("read lanes"),
          ),
        reviewsSince: (installationId, n, now) =>
          Effect.gen(function* () {
            yield* days({ days: n, now });
            return yield* reviewsWhere(installationId, sql`f.created_at > ${now - n * DAY_MS}`);
          }).pipe(wrap("read reviews")),
        reviewsOfPrsSince,
        reviewStats: (installationId, slice, n, now) =>
          Effect.map(reviewsOfPrsSince(installationId, n, now), (reviews) =>
            reviewStats(
              reviews.filter(
                (r) =>
                  Option.getOrElse(
                    Option.map(slice.repoId, (id) => id === r.repoId),
                    () => true,
                  ) &&
                  Option.getOrElse(
                    Option.map(slice.within, (ids) => ids.includes(r.repoId)),
                    () => true,
                  ),
              ),
              n,
            ),
          ),
      });
    }),
  );
}
