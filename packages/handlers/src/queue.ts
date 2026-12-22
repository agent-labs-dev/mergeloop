// The queue's history: `history` and `history_stats` of `crates/web/src/api.rs`, read from the
// workspace database's projections (`History`). The group's other routes read a repo's queue
// from its object and GitHub: `lanes` asks the object of each readable repo whose queue runs
// for its lanes (`QueueLanes`), and shows one that cannot answer as that repo, said why
// (`unavailable`), among the others; `open_pulls` answers 501 as before; `events` reads a
// repo's events as `PullStatus.events` does: from its object when its queue runs, else from the
// workspace database's projection.
//
// The Rust names a repo by its name in each row; the projections by GitHub's id. A request's
// repos are the ones GitHub names to the caller, by id: the repos it lists as readable, each with
// its id (`Readable.ids`), and the one asked among them, whatever its ASCII case; for `lanes` of
// one repo, its id as GitHub names it to the caller (`repoIdIn`). Our rows are read by those ids
// alone, and each repo answers under the name asked or listed. Unlike the Rust, on purpose, which
// reads by name: a repo we keep under a name GitHub now gives another repo shows nothing of it.
import { OutOfRange } from "@mergeloop/api";
import { type ApiError, BadRequest } from "@mergeloop/api/errors";
import { QueueHandlers } from "@mergeloop/api/handlers";
import type { ApiViews, Views } from "@mergeloop/api/routes";
import { CurrentCaller, type Readable, readableId } from "@mergeloop/auth";
import { type Lane, type PrNumber, RepoName, Steps } from "@mergeloop/core";
import type { StoreError } from "@mergeloop/store/errors";
import {
  type DeveloperStats,
  type ExitRecord,
  type ExitStats,
  type Grouped,
  History,
  type Slice,
  type SpendStats,
} from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { ReviewRead } from "./agentReview.ts";
import { authError, internal } from "./common.ts";
import type { NeedRead } from "./need.ts";
import { onOneClock } from "./OneClock.ts";
import { openPulls } from "./openPulls.ts";
import { PullStatus, type QueueEvent, type QueueRead } from "./pullStatus.ts";
import { GitHubAccess, type GitHubAccessShape } from "./repoGitHub.ts";

type HistoryQuery = {
  readonly days: number;
  readonly repo?: string | undefined;
  readonly author?: string | undefined;
  readonly outcome?: ApiViews.OutcomeView | undefined;
  readonly before?: number | OutOfRange | undefined;
  readonly pr?: number | OutOfRange | undefined;
};

export const storeFailed = internal("the store");

/** A repository's object did not answer with its lanes. */
export class QueueLanesFailed extends Data.TaggedError("QueueLanesFailed")<{
  readonly repoId: number;
  readonly cause: unknown;
}> {}

/** What each repository's object shows of its queue. */
export class QueueLanes extends Context.Service<
  QueueLanes,
  {
    /** Its lanes, as the queue's route shows them (`laneViews.ts` `repoLanes`). */
    readonly ofRepo: (
      repoId: number,
      repo: RepoName,
    ) => Effect.Effect<ReadonlyArray<Views.LaneView>, QueueLanesFailed>;
    /** Its lanes and the last exits of `prs`, from one transaction (`pullStatus.ts` `queueRead`). */
    readonly read: (
      repoId: number,
      repo: RepoName,
      prs: ReadonlyArray<PrNumber>,
    ) => Effect.Effect<QueueRead, QueueLanesFailed>;
    /** Its events, newest first, of `pr` or of all, at most `limit` (`pullStatus.ts` `queueEvents`). */
    readonly events: (
      repoId: number,
      pr: Option.Option<PrNumber>,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<QueueEvent>, QueueLanesFailed>;
    /**
     * What `next_need` reads of PR `pr` besides its status, from one transaction: its last exit,
     * the newest `limit` events of `eventsOf` (the PR, or the stack's layer that holds it), and
     * when it last joined the queue.
     */
    readonly need: (
      repoId: number,
      repo: RepoName,
      pr: PrNumber,
      limit: number,
    ) => Effect.Effect<NeedRead, QueueLanesFailed>;
    /**
     * PR `pr`'s review of `head`, or its newest of any head without one, as `repo` names it
     * (`agentReview.ts`): none before its first.
     */
    readonly review: (
      repoId: number,
      repo: RepoName,
      pr: PrNumber,
      head: Option.Option<string>,
    ) => Effect.Effect<Option.Option<ReviewRead>, QueueLanesFailed>;
    /**
     * Runs PR `pr`'s failed review of exactly `head` again, as its author asked, unless it ran
     * `max` times or was made for another branch than `trunk`: whether it will run.
     */
    readonly retryForAuthor: (
      repoId: number,
      pr: PrNumber,
      head: string,
      trunk: string,
      max: number,
    ) => Effect.Effect<boolean, QueueLanesFailed>;
    /**
     * Owes PR `pr`'s given-up post of its review of `head` again, as its author asked: done; at
     * the author's retries' `max`; changed, the review no longer one whose post was given up; or
     * not queued, the PR in no lane, which spends no retry.
     */
    readonly retryPostForAuthor: (
      repoId: number,
      pr: PrNumber,
      head: string,
      trunk: string,
      max: number,
    ) => Effect.Effect<PostRetry, QueueLanesFailed>;
  }
>()("@mergeloop/handlers/QueueLanes") {}

/** What an author's retry of a review's given-up post came to (`QueueLanes.retryPostForAuthor`). */
export type PostRetry = "done" | "limit" | "changed" | "not queued";

/** How many repositories' objects one request asks at once. */
export const LANES_AT_ONCE = 8;

/** `HISTORY_PAGE`: the exits a page of history holds. */
export const HISTORY_PAGE = 50;

/** `x as u32`: the low 32 bits. */
export const asU32 = (n: number) => Number(BigInt.asUintN(32, BigInt(Math.trunc(n))));

/** `HistoryQuery::repo`: none, or `owner/name`, else 400. */
export const queryRepo = (q: {
  readonly repo?: string | undefined;
}): Effect.Effect<Option.Option<RepoName>, ApiError> =>
  q.repo === undefined
    ? Effect.succeed(Option.none())
    : Option.match(RepoName.parse(q.repo), {
        onNone: () => Effect.fail(new BadRequest({ message: "repo must be owner/name" })),
        onSome: (r) => Effect.succeed(Option.some(r)),
      });

/** `HistoryQuery::days`: 1 to 365, else 400. */
export const queryDays = (q: { readonly days: number }): Effect.Effect<number, ApiError> =>
  q.days >= 1 && q.days <= 365
    ? Effect.succeed(q.days)
    : Effect.fail(new BadRequest({ message: "days must be from 1 to 365" }));

/** `caller.workspace_repos(id)`: a signed-in user's workspace and the repos they can read. */
export const workspaceRepos = (
  id: number | OutOfRange,
): Effect.Effect<readonly [number, Readable], ApiError, CurrentCaller> =>
  Effect.flatMap(CurrentCaller, (caller) =>
    // A `u64` past what a number holds is no installation's: an id no one has.
    Effect.catch(caller.workspaceRepos(typeof id === "number" ? id : -1), authError),
  );

type Reads = Context.Service.Shape<typeof History>;

/** The repos a request's slice names, by id: those of the readable ones, and `repo`'s. */
export interface Named {
  /** The readable repos we keep live, by the ids GitHub listed them with. */
  readonly within: ReadonlyArray<number>;
  /** `repo`'s id: `None` without a `repo`, `Some(None)` when it is no readable repo we keep. */
  readonly repo: Option.Option<Option.Option<number>>;
  /** Each one's name as asked, or else as GitHub listed it: what the answer calls it. */
  readonly names: ReadonlyMap<number, string>;
}

/**
 * `Named`, from the ids GitHub listed the readable repos with, and one read of our live repos by
 * those ids. `repo` is the readable repo of its name, whatever its ASCII case.
 */
export const named = (
  history: Reads,
  id: number,
  readable: Readable,
  repo: Option.Option<RepoName>,
): Effect.Effect<Named, ApiError> =>
  Effect.gen(function* () {
    const listed = readable.names.flatMap((n) =>
      Option.toArray(Option.map(readableId(readable, n), (repoId) => [repoId, n] as const)),
    );
    const found = yield* history
      .repos(
        id,
        listed.map(([repoId]) => repoId),
      )
      .pipe(Effect.mapError(storeFailed));
    const live = new Set(found.map((r) => r.repoId));
    const names = new Map(listed.filter(([repoId]) => live.has(repoId)));
    const asked = Option.map(repo, (r) =>
      Option.filter(readableId(readable, r.toString()), (repoId) => live.has(repoId)),
    );
    if (Option.isSome(repo) && Option.isSome(asked) && Option.isSome(asked.value))
      names.set(asked.value.value, repo.value.toString());
    return { within: [...names.keys()], repo: asked, names };
  });

/** `e`, under the name the request calls its repo. */
const calledIn =
  (n: Named) =>
  (e: ExitRecord): ExitRecord => ({
    ...e,
    repo: n.names.get(e.repoId) ?? e.repo,
  });

/** `s`, its repo under the name the request calls it. */
const labelledIn =
  (n: Named) =>
  (s: ExitStats): ExitStats => ({
    ...s,
    repo: Option.map(s.repo, (r) => ({ ...r, name: n.names.get(r.repoId) ?? r.name })),
  });

/**
 * `HistoryQuery::slice`, by id: the readable repos, and `repo`'s alone when it asks for one. A
 * name no live repo has matches no exit, as the Rust's name matches none.
 */
export const sliceOf = (n: Named, author: Option.Option<string>, withRepo = true): Slice =>
  Option.match(withRepo ? n.repo : Option.none(), {
    onNone: (): Slice => ({ repoId: Option.none(), within: Option.some(n.within), author }),
    onSome: (repoId): Slice =>
      Option.isSome(repoId)
        ? { repoId, within: Option.some(n.within), author }
        : { repoId: Option.none(), within: Option.some([]), author },
  });

const personView = (p: Lane.Person): ApiViews.ExitView["author"] & object => ({
  login: p.login,
  avatar_url: p.avatarUrl,
});

/** `From<ExitRecord> for ExitView`. */
export const exitView = (e: ExitRecord): ApiViews.ExitView => ({
  id: e.id,
  repo: e.repo,
  trunk: e.trunk,
  number: asU32(e.pr),
  outcome: e.outcome === "merged" ? "merged" : e.outcome === "ejected" ? "ejected" : "removed",
  detail: e.detail,
  title: e.summary.title,
  url: e.summary.url,
  author: Option.getOrNull(Option.map(e.summary.author, personView)),
  fork: e.summary.fork,
  enqueued_at: Option.getOrNull(e.enqueuedAt),
  steps: Option.match(e.steps, {
    onNone: () => [],
    onSome: (times) =>
      Steps.ALL.flatMap((step) => {
        const secs = times[step];
        return secs === undefined ? [] : [{ step, secs }];
      }),
  }),
  at: e.at,
});

/** `From<ExitStats> for StatsView`. */
const statsView = (s: ExitStats): ApiViews.StatsView => ({
  repo: Option.getOrNull(Option.map(s.repo, (r) => r.name)),
  merged: asU32(s.merged),
  ejected: asU32(s.ejected),
  removed: asU32(s.removed),
  p50_secs: Option.getOrNull(s.p50Secs),
  p95_secs: Option.getOrNull(s.p95Secs),
});

/** `From<DeveloperStats> for DeveloperStatsView`. */
const developerView = (s: DeveloperStats): ApiViews.DeveloperStatsView => ({
  author: personView(s.author),
  bot: s.author.bot,
  merged: asU32(s.merged),
  ejected: asU32(s.ejected),
  removed: asU32(s.removed),
  p50_secs: Option.getOrNull(s.p50Secs),
  p95_secs: Option.getOrNull(s.p95Secs),
});

const noRuns = (): ApiViews.LlmRunsView => ({
  runs: 0,
  failed: 0,
  turns: 0,
  cost_usd: 0,
  unpriced: 0,
});

/**
 * `llm_stats`: the runs by model and effort, in the order their first run came, then the
 * costliest first, a stable sort. Here from the sums per model, effort and task, each with its
 * first run's id.
 */
export const llmStats = (groups: ReadonlyArray<SpendStats>): Array<ApiViews.LlmStatsView> => {
  const by = new Map<string, { first: number; view: ApiViews.LlmStatsView }>();
  for (const g of groups) {
    const model = Option.getOrNull(g.model);
    const effort = Option.getOrNull(g.effort);
    const key = JSON.stringify([model, effort]);
    let at = by.get(key);
    if (at === undefined) {
      at = {
        first: g.first,
        view: { model, effort, rebase: noRuns(), fix: noRuns(), review: noRuns() },
      };
      by.set(key, at);
    }
    at.first = Math.min(at.first, g.first);
    at.view = {
      ...at.view,
      [g.task]: {
        runs: asU32(g.runs),
        failed: asU32(g.failed),
        turns: asU32(g.turns),
        cost_usd: g.costUsd,
        unpriced: asU32(g.unpriced),
      },
    };
  }
  const cost = (l: ApiViews.LlmStatsView) => l.rebase.cost_usd + l.fix.cost_usd + l.review.cost_usd;
  return [...by.values()]
    .sort((a, b) => a.first - b.first)
    .map((g) => g.view)
    .sort((a, b) => cost(b) - cost(a));
};

/** The outcomes an `outcome` keeps, as the store names them. */
const OUTCOMES: Readonly<Record<ApiViews.OutcomeView, ReadonlyArray<string>>> = {
  merged: ["merged"],
  ejected: ["ejected"],
  removed: ["dequeued", "cancelled", "merged-outside"],
};

/** A truncated statistic is still answered, with its largest groups; the log says so. */
const truncated = (what: string, id: number) => (g: { readonly truncated: boolean }) =>
  g.truncated
    ? Effect.logWarning(`${what}: only the largest groups`).pipe(
        Effect.annotateLogs({ installation: id }),
      )
    : Effect.void;

const history = (h: Reads, params: { readonly id: number | OutOfRange }, q: HistoryQuery) =>
  Effect.gen(function* () {
    const [id, readable] = yield* workspaceRepos(params.id);
    const repo = yield* queryRepo(q);
    const pr = Option.isSome(repo) ? Option.fromNullishOr(q.pr) : Option.none();
    // One PR of the repo is from any time; otherwise the window.
    const days = Option.isSome(pr) ? Option.none() : Option.some(yield* queryDays(q));
    const empty: ApiViews.ExitsPage = { exits: [], next: null };
    // A number past what JavaScript holds: a PR no repo has; ids all below a positive one.
    if (Option.isSome(pr) && pr.value instanceof OutOfRange) return empty;
    const before = q.before instanceof OutOfRange ? undefined : q.before;
    if (q.before instanceof OutOfRange && q.before.digits.startsWith("-")) return empty;
    if (before !== undefined && before < 0) return empty;
    const n = yield* named(h, id, readable, repo);
    const slice = sliceOf(n, Option.fromNullishOr(q.author));
    const exits = yield* h
      .exits(
        {
          installationId: id,
          slice,
          outcomes: q.outcome === undefined ? [] : OUTCOMES[q.outcome],
          days,
          before: Option.fromNullishOr(before),
          limit: HISTORY_PAGE,
          pr: pr as Option.Option<number>,
        },
        yield* Clock.currentTimeMillis,
      )
      .pipe(Effect.mapError(storeFailed));
    const last = exits.at(-1);
    return {
      exits: exits.map(calledIn(n)).map(exitView),
      next: exits.length === HISTORY_PAGE && last !== undefined ? last.id : null,
    } satisfies ApiViews.ExitsPage;
  });

/**
 * How a person reads a list of names: ASCII case aside, then by bytes. The Rust's database orders
 * by its `en_US` collation, which sets case aside too; it also sets punctuation aside at first,
 * which this does not (`a-c` before `ab` here, after there).
 */
export const byName = (x: string, y: string): number => {
  const lower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const [a, b] = [lower(x), lower(y)];
  return a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0;
};

/** A period's repos by name, then id; every repo's together last. */
const inOrder = (rows: ReadonlyArray<ExitStats>): Array<ExitStats> => {
  const repos = rows.flatMap((r) => (Option.isSome(r.repo) ? [{ ...r, label: r.repo.value }] : []));
  repos.sort((a, b) => byName(a.label.name, b.label.name) || a.label.repoId - b.label.repoId);
  return [...repos, ...rows.filter((r) => Option.isNone(r.repo))];
};

/**
 * A period's rows, with the asked repo's in its place. The Rust has no cap on repos; here a
 * period keeps the `MAX_GROUPS` largest, which may cut the one the request names. Then, and only
 * then, one read more: the repo's own row, from the same slice.
 */
const withAsked = (
  asked: Slice,
  period: Grouped<ExitStats>,
  read: (slice: Slice) => Effect.Effect<Grouped<ExitStats>, StoreError>,
) =>
  Effect.gen(function* () {
    if (Option.isNone(asked.repoId) || !period.truncated) return period.rows;
    const repoId = asked.repoId.value;
    if (period.rows.some((r) => Option.isSome(r.repo) && r.repo.value.repoId === repoId)) {
      return period.rows;
    }
    const own = (yield* read(asked)).rows.find((r) => Option.isSome(r.repo));
    return own === undefined ? period.rows : [...period.rows, own];
  });

const historyStats = (h: Reads, params: { readonly id: number | OutOfRange }, q: HistoryQuery) =>
  Effect.gen(function* () {
    const [id, readable] = yield* workspaceRepos(params.id);
    const repo = yield* queryRepo(q);
    const days = yield* queryDays(q);
    const now = yield* Clock.currentTimeMillis;
    const n = yield* named(h, id, readable, repo);
    const author = Option.fromNullishOr(q.author);
    const slice = sliceOf(n, author);
    // Each repo's of the author's, and each author's of the repo's, so either can break down
    // the other.
    const byRepo = sliceOf(n, author, false);
    const byAuthor = sliceOf(n, Option.none());
    const s = yield* Effect.all(
      {
        current: h.exitStats(id, byRepo, days, 0, now).pipe(Effect.tap(truncated("repos", id))),
        previous: h
          .exitStats(id, byRepo, 2 * days, days, now)
          .pipe(Effect.tap(truncated("repos", id))),
        developers: h
          .developerStats(id, byAuthor, days, now)
          .pipe(Effect.tap(truncated("developers", id))),
        mergedByDay: h.mergedByDay(id, slice, days, now),
        steps: h.stepStats(id, slice, days, now),
        spends: h.spendStats(id, slice, days, now).pipe(Effect.tap(truncated("agent runs", id))),
      },
      { concurrency: "unbounded" },
    ).pipe(Effect.mapError(storeFailed));
    const [current, previous] = yield* Effect.all([
      withAsked(slice, s.current, (sl) => h.exitStats(id, sl, days, 0, now)),
      withAsked(slice, s.previous, (sl) => h.exitStats(id, sl, 2 * days, days, now)),
    ]).pipe(Effect.mapError(storeFailed));
    return {
      current: inOrder(current.map(labelledIn(n))).map(statsView),
      previous: inOrder(previous.map(labelledIn(n))).map(statsView),
      developers: [...s.developers.rows]
        .sort((a, b) => byName(a.author.login, b.author.login))
        .map(developerView),
      merged_by_day: s.mergedByDay.map(asU32),
      steps: s.steps.map((st) => ({
        step: st.step,
        mean_secs: st.meanSecs,
        p50_secs: st.p50Secs,
        p95_secs: st.p95Secs,
      })),
      llms: llmStats(s.spends.rows),
    } satisfies ApiViews.HistoryStatsView;
  });

/** How many events `events` answers: the Rust's. */
export const EVENTS_LIMIT = 200;

/**
 * `events`: `repo_name`, then `caller.repo(id, repo)`, then the repo's events, newest first, of
 * the PR asked or of all (`PullStatus.events`), of the repo GitHub names to the caller by its
 * id. A PR number past what a number holds is no PR's: none.
 */
const events = (
  status: Context.Service.Shape<typeof PullStatus>,
  params: { readonly id: number | OutOfRange },
  q: { readonly repo: string; readonly pr?: number | OutOfRange | undefined },
) =>
  Effect.gen(function* () {
    const repo = yield* Option.match(RepoName.parse(q.repo), {
      onNone: () => Effect.fail(new BadRequest({ message: "repo must be owner/name" })),
      onSome: Effect.succeed,
    });
    const caller = yield* CurrentCaller;
    const id = yield* Effect.catch(
      caller.repo(typeof params.id === "number" ? params.id : -1, repo),
      authError,
    );
    // The repo GitHub names to the caller there, by its id: never another repo our rows keep under
    // the name.
    const repoId = yield* Effect.catch(caller.repoIdIn(id, repo), authError);
    if (q.pr instanceof OutOfRange) return [];
    return yield* status
      .events({ repoId, name: repo }, id, Option.fromNullishOr(q.pr), EVENTS_LIMIT)
      .pipe(Effect.mapError(internal("a repo's events")));
  });

/**
 * `lanes`: `repo` as `owner/name` else 400; then `caller.repo(id, repo)` for one repo, or
 * `caller.workspace_repos(id)` for the repos the user reads. The Rust reads the installation's
 * lanes from its store, ordered by repo and trunk, and keeps those of the repos asked; here each
 * such repo's object is asked for its own, found by the id GitHub names it with to the caller.
 */
/** A repo whose object could not answer: shown as that repo, with no trunk, and said why. */
const unreadable = (name: RepoName): Views.LaneView => ({
  repo: name.toString(),
  trunk: "",
  entries: [],
  batch: null,
  unavailable: "its queue could not be read",
});

const lanes = (
  h: Reads,
  queues: Context.Service.Shape<typeof QueueLanes>,
  params: { readonly id: number | OutOfRange },
  q: { readonly repo?: string | undefined },
) =>
  Effect.gen(function* () {
    const repo = yield* queryRepo(q);
    // The repos GitHub names to the caller, by id: the one asked, or those it lists as readable.
    const [id, asked] = yield* Option.match(repo, {
      onNone: () =>
        Effect.map(
          workspaceRepos(params.id),
          ([id, r]) =>
            [
              id,
              r.names.flatMap((n) =>
                Option.toArray(Option.map(readableId(r, n), (repoId) => ({ repoId, name: n }))),
              ),
            ] as const,
        ),
      onSome: (r) =>
        Effect.flatMap(CurrentCaller, (caller) =>
          Effect.catch(
            Effect.flatMap(caller.repo(typeof params.id === "number" ? params.id : -1, r), (id) =>
              Effect.map(
                caller.repoIdIn(id, r),
                (repoId) => [id, [{ repoId, name: r.toString() }]] as const,
              ),
            ),
            authError,
          ),
        ),
    });
    // Each answers under the name asked, or listed; our rows are read by id alone.
    const nameOf = new Map(asked.map((a) => [a.repoId, a.name]));
    const found = (yield* h
      .repos(
        id,
        asked.map((a) => a.repoId),
      )
      .pipe(Effect.mapError(storeFailed))).flatMap((r) => {
      const name = nameOf.get(r.repoId);
      return name === undefined ? [] : [{ ...r, name }];
    });
    // Only a repo whose queue runs has lanes: the rest are never asked, nor their objects made.
    const views = yield* Effect.forEach(
      found.filter((r) => r.on),
      (r) =>
        Option.match(RepoName.parse(r.name), {
          onNone: () => Effect.succeed<ReadonlyArray<Views.LaneView>>([]),
          onSome: (name) =>
            queues
              .ofRepo(r.repoId, name)
              .pipe(
                Effect.catch((e) =>
                  Effect.logWarning("a repo's lanes could not be read").pipe(
                    Effect.annotateLogs({ repoId: e.repoId, cause: String(e.cause) }),
                    Effect.as([unreadable(name)]),
                  ),
                ),
              ),
        }),
      { concurrency: LANES_AT_ONCE },
    );
    return views
      .flat()
      .sort((a, b) => byName(a.repo, b.repo) || byName(a.trunk, b.trunk)) as Array<Views.LaneView>;
  });

export const make = (
  h: Reads,
  queues: Context.Service.Shape<typeof QueueLanes>,
  status: Context.Service.Shape<typeof PullStatus>,
  access: GitHubAccessShape,
) =>
  onOneClock(
    QueueHandlers.of({
      lanes: ({ params, query }) => lanes(h, queues, params, query),
      openPulls: openPulls({ history: h, status, access }),
      events: ({ params, query }) => events(status, params, query),
      history: ({ params, query }) => history(h, params, query),
      historyStats: ({ params, query }) => historyStats(h, params, query),
    }),
  );

export const QueueLive: Layer.Layer<
  QueueHandlers,
  never,
  History | QueueLanes | PullStatus | GitHubAccess
> = Layer.effect(
  QueueHandlers,
  Effect.gen(function* () {
    return make(yield* History, yield* QueueLanes, yield* PullStatus, yield* GitHubAccess);
  }),
);
