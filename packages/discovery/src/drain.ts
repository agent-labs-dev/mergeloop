// One bounded run that serves the asks: the reads of `discover_once` and `follow_renames` in
// `crates/mergepatrol/src/queue.rs`, for one installation or one repository at a time.
//
// A run, in order: hold the one run as the App (another run holds it: nothing done; discovery
// kept another App: nothing done, and the run fails loudly; no App kept yet: confirm this one,
// `confirmApp`, or do nothing and fail loudly); then, while both budgets last, take up to
// `unitsPerCall` due asks (an installation's with up to `covered` asks of its repositories that
// its read answers too), and serve each; let the run go. An ask is served at most once a run:
// one settled while asked again is due just after the run's time, one retried later still.
//
// Each fact is written when it is learned, and nothing is deleted. What GitHub, as the App, shows
// of an installation is written at once, in its own batch, by its one writer (`sighted`):
// - 404 (`Gone`): its live repositories retired and marked as its 404's; read again as
//   `goneRecheck` says, so a moment's 404 heals within the hour and a real uninstall costs a read
//   a day. Its secrets, settings and account stay: deleting them is a separate, later decision.
// - 200 (`Alive`): its account; suspended or not; gone no longer, and what its 404 marked back.
//   Whatever fails after this, it stays seen alive.
// - Suspended: that is all; its repositories cannot be read and stay as they are.
// - Otherwise, as the installation: every repository it has (`repositories`, whole or failed),
//   which have the config file (`configured`; one GitHub will not show keeps what it had). A
//   live row the listing lacks is retired when GitHub's one page said so, or when its name went
//   to a listed repository; from a listing of several pages, which a repository added and
//   another removed between two pages can fool, only once confirmed, one by one, up to
//   `confirmCap` a read, starting where the last read without progress stopped: GitHub, by its
//   row's name, shows no such repository to the installation, another under that name, or, as
//   the App, another installation or none. The listing is written with what was confirmed, and
//   the asks it answered settled (the installation's own, unless rows are left to confirm; the
//   asks of repositories it listed or retired, always). Rows left to confirm leave its own ask,
//   due again at once if this read retired something, or else a try: it backs off.
// - Too large for one read (`TooLarge`): said and logged with its size; a try.
// One repository's read, by the name its row holds: the repository, as the installation; its id
// must be the one asked for; then the installation that has it, as the App, must be the one asked
// for, which is a sighting of it alive (`sighted`, at once); then its config file. Written in one
// batch with its ask. A 404, another id, another
// installation, no row, or a repository GitHub no longer shows by its node, asks for the
// installation instead: one repository's read never retires anything. A failure is a try; a
// second asks for the installation.
//
// Failures: a rate limit ends the run there, the ask untouched, first again next run. The GitHub
// budget spent ends the run too; a unit that had the whole budget and still could not finish
// counts a try and waits. Another failure of GitHub's, or the store refusing the unit's write for
// its own data (`storeFault`: refused before the database, or a constraint or size the database
// names), is a try of the unit's own ask: it waits `backoff(tries)` behind the rest, the run goes
// on, and the asks it carried stay due, to be served alone. A run that lost its hold, or any other
// failure of the store (a timeout, an overloaded D1), ends the run, the ask untouched; nothing is
// settled that was not written.
//
// Bounded: GitHub, `budget` requests (`RUN_BUDGET`), every retry, redirect hop and token mint
// counted. D1, `d1Budget` calls (`D1_BUDGET`), a statement or a batch each: the hold, a `due` per
// `unitsPerCall` units, at most three a unit (its sighting, its write, a try if the write is
// refused) and the release; a unit
// starts only with `UNIT_D1` left. Every list a run hands the store is bounded by what the store
// takes: `unitsPerCall ≤ MAX_UNITS`, `covered ≤ MAX_COVERED`, so a unit settles at most
// `MAX_SERVED`.
import { RepoName } from "@mergeloop/core";
import {
  type Counter,
  type GitHubError,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  type InstallationInfo,
  Installations,
  isBudgetExceeded,
  type ListedRepo,
  RequestCount,
} from "@mergeloop/github";
import type { StoreError } from "@mergeloop/store/errors";
import {
  type Asked,
  Discovered,
  type LiveRepo,
  MAX_COVERED,
  MAX_UNITS,
  type Shown,
  storeFault,
  type Unit,
  type Workspace,
} from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/**
 * The most requests to GitHub one run sends, every retry, redirect hop and token mint counted.
 * With `D1_BUDGET`, 500 of a Worker's 1,000 subrequests.
 */
export const RUN_BUDGET = 400;

/** The most calls to D1 one run makes, each statement or batch one. */
export const D1_BUDGET = 100;

/**
 * The D1 calls a unit needs left to start: its three (its sighting, its write, a try if the write
 * is refused), and the run's release.
 */
export const UNIT_D1 = 4;

/** How many due asks one call takes. */
export const UNITS_PER_CALL = 20;

/** How many of its repositories' asks an installation's unit carries. */
export const COVERED = 100;

/**
 * How many of the live rows a listing of several pages lacks one read confirms gone: two
 * requests each, 100 of the run's 400 with the largest read's 152.
 */
export const CONFIRM_CAP = 50;

/** The most pages of the App's installations a first run reads to confirm its App. */
export const CONFIRM_PAGES = 10;

/** The longest a run waits for its release: past it, the lease ends at its own time. */
export const RELEASE_MS = 5_000;

/** How long a run holds the one run: past a Worker's longest, a cron's 15 minutes. */
export const HOLD_MS = 20 * 60 * 1000;

const MINUTE = 60 * 1000;

/** How long an ask whose read failed `tries` times waits: a minute, doubling, at most an hour. */
export const backoff = (tries: number): number =>
  Math.min(MINUTE * 2 ** Math.min(tries, 6), 60 * MINUTE);

/** The calls to D1 a run may still make. */
export class D1Calls {
  used = 0;
  constructor(readonly limit: number) {}
  get left(): number {
    return this.limit - this.used;
  }
  /** One call to D1. */
  call<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      this.used++;
      return self;
    });
  }
}

/** A run's sizes and budgets. */
export interface DrainOptions {
  readonly budget: number;
  readonly d1Budget: number;
  readonly holdMs: number;
  /** Who holds the run: a fresh id each run. */
  readonly holder: string;
  readonly unitsPerCall: number;
  readonly covered: number;
  readonly confirmCap: number;
}

export const DEFAULTS: Omit<DrainOptions, "holder"> = {
  budget: RUN_BUDGET,
  d1Budget: D1_BUDGET,
  holdMs: HOLD_MS,
  unitsPerCall: UNITS_PER_CALL,
  covered: COVERED,
  confirmCap: CONFIRM_CAP,
};

/** What a run serves with. */
export interface Run {
  readonly gh: Installations["Service"];
  readonly store: Discovered["Service"];
  readonly now: number;
  readonly d1: D1Calls;
  readonly options: DrainOptions;
  /** This unit is the run's first: it had the whole GitHub budget. */
  readonly first: boolean;
  /** Installations too large to read, and their sizes. */
  readonly tooLarge: Array<{ readonly installationId: number; readonly total: number }>;
}

/** How serving a unit ended. */
export type Served =
  | { readonly _tag: "Written" }
  /** Gone, as GitHub said: its repositories retired, nothing deleted. */
  | { readonly _tag: "Retired" }
  /** One repository's read asked for its installation instead. */
  | { readonly _tag: "Escalated" }
  /** Failed, or made no progress: a try, and later. */
  | { readonly _tag: "Retried" }
  /** The run must end here, the unit's asks as they were. */
  | { readonly _tag: "Stop"; readonly until: Option.Option<DateTime.Utc> };

const STOP: Served = { _tag: "Stop", until: Option.none() };
const RETRIED: Served = { _tag: "Retried" };

/** A try of `ask`: due after its backoff. */
const tryAgain = (run: Run, ask: Asked) =>
  Effect.as(
    run.d1.call(run.store.retry(run.options.holder, ask, run.now + backoff(ask.tries))),
    RETRIED,
  );

/** The unit's read of `ask` failed with `e`: end the run, or let the ask wait its turn again. */
export const failed = (run: Run, ask: Asked, e: GitHubError): Effect.Effect<Served, StoreError> => {
  if (e instanceof GitHubRateLimited) {
    return Effect.succeed({ _tag: "Stop", until: Option.some(e.until) });
  }
  // The budget spent: ends the run, unless this unit had all of it: then it is too costly for a
  // run now, and waits behind the others.
  if (isBudgetExceeded(e) && !run.first) return Effect.succeed(STOP);
  return Effect.andThen(
    Effect.logWarning("could not read again").pipe(
      Effect.annotateLogs({
        installation: ask.installationId,
        repository: ask.repoId,
        error: e._tag,
        tries: ask.tries + 1,
      }),
    ),
    tryAgain(run, ask),
  );
};

/**
 * A write of the unit's own: its result, or, when the store refuses it for the unit's own data
 * (as it refuses a listing that cannot be GitHub's), a try of the unit's ask, the run going on.
 * A run that lost its hold, or a store that failed otherwise, fails, which ends the run.
 */
const own = <A>(
  run: Run,
  ask: Asked,
  write: Effect.Effect<A, StoreError>,
): Effect.Effect<Result.Result<A, Served>, StoreError> =>
  Effect.gen(function* () {
    const done = yield* Effect.result(run.d1.call(write));
    if (Result.isSuccess(done)) return Result.succeed(done.success);
    if (storeFault(done.failure) !== "Unit") return yield* Effect.fail(done.failure);
    yield* Effect.logWarning("the store refused a unit's write").pipe(
      Effect.annotateLogs({
        installation: ask.installationId,
        repository: ask.repoId,
        reason: done.failure.message,
      }),
    );
    return Result.fail(yield* tryAgain(run, ask));
  });

const workspace = (info: InstallationInfo): Workspace => ({
  installationId: info.id,
  account: info.account,
  accountType: info.accountType,
  avatarUrl: info.avatarUrl,
});

/** GitHub, as the App, showed the installation `info`. */
const alive = (info: InstallationInfo) =>
  ({ _tag: "Alive", workspace: workspace(info), suspended: info.suspended }) as const;

const shown = (
  repo: ListedRepo,
  found: {
    readonly withConfig: ReadonlySet<number>;
    readonly missing: ReadonlySet<number>;
    readonly unreadable: ReadonlySet<number>;
  },
): Shown => ({
  repoId: repo.repoId,
  name: repo.name,
  private: repo.private,
  // A node GitHub would not show, or could not resolve: unknown, so its row keeps what it had.
  hasConfig:
    found.unreadable.has(repo.repoId) || found.missing.has(repo.repoId)
      ? Option.none()
      : Option.some(found.withConfig.has(repo.repoId)),
});

const stopping = (e: GitHubError) => e instanceof GitHubRateLimited || isBudgetExceeded(e);

/**
 * Whether GitHub shows the live row `row` gone from `installationId`: by its name, no such
 * repository to the installation, another repository, or, as the App, another installation or
 * none. `Fail` with what GitHub would not answer.
 */
const confirmGone = (run: Run, installationId: number, row: LiveRepo) =>
  Effect.gen(function* () {
    const name = RepoName.parse(row.name);
    // A row whose name no repository could have names nothing GitHub could show.
    if (Option.isNone(name)) return true;
    const repo = yield* Effect.result(run.gh.repository(installationId, name.value));
    if (Result.isFailure(repo)) {
      if (repo.failure instanceof GitHubNotFound) return true;
      return yield* Effect.fail(repo.failure);
    }
    if (repo.success.repoId !== row.repoId) return true;
    const owner = yield* run.gh.installationOf(repo.success.name);
    return Option.getOrUndefined(owner)?.id !== installationId;
  });

/** `rows` from the `start`-th on, then the ones before: each its turn. */
const rotated = <A>(rows: ReadonlyArray<A>, start: number): ReadonlyArray<A> => {
  if (rows.length === 0) return rows;
  const at = start % rows.length;
  return [...rows.slice(at), ...rows.slice(0, at)];
};

/** Reads the installation whole, writing each answer as it comes. */
export const serveInstallation = (run: Run, unit: Unit): Effect.Effect<Served, StoreError> =>
  Effect.gen(function* () {
    const id = unit.ask.installationId;
    const holder = run.options.holder;
    const asks = [unit.ask, ...unit.covered];
    const found = yield* Effect.result(run.gh.installation(id));
    if (Result.isFailure(found)) return yield* failed(run, unit.ask, found.failure);
    if (Option.isNone(found.success)) {
      // GitHub, asked as the App, says it does not exist: retired, nothing deleted.
      const gone = yield* own(
        run,
        unit.ask,
        run.store.sighted(holder, { _tag: "Gone", installationId: id }, asks, run.now),
      );
      return Result.isFailure(gone) ? gone.failure : ({ _tag: "Retired" } as const);
    }
    const info = found.success.value;
    // GitHub showed it: so it is written, whatever follows. Suspended, that is all there is.
    const seen = yield* own(
      run,
      unit.ask,
      run.store.sighted(holder, alive(info), info.suspended ? asks : [], run.now),
    );
    if (Result.isFailure(seen)) return seen.failure;
    if (info.suspended) return { _tag: "Written" } as const;
    const listing = yield* Effect.result(run.gh.repositories(id));
    if (Result.isFailure(listing)) return yield* failed(run, unit.ask, listing.failure);
    if (listing.success._tag === "TooLarge") {
      const total = listing.success.total;
      run.tooLarge.push({ installationId: id, total });
      yield* Effect.logError("an installation is too large to read").pipe(
        Effect.annotateLogs({ installation: id, repositories: total }),
      );
      return yield* failed(
        run,
        unit.ask,
        new GitHubFailed({ reason: `installation ${id}: ${total} repositories, too many to read` }),
      );
    }
    const { repos, pages } = listing.success;
    const configured = yield* Effect.result(run.gh.configured(id, repos));
    if (Result.isFailure(configured)) return yield* failed(run, unit.ask, configured.failure);
    const live = seen.success;
    const listedIds = new Set(repos.map((r) => r.repoId));
    const listedNames = new Set(repos.map((r) => r.name.toString()));
    const lacking = live.filter((l) => !listedIds.has(l.repoId));
    // GitHub's one page lacks it, or its name went to a listed repository: GitHub said.
    const retire = lacking
      .filter((l) => pages === 1 || listedNames.has(l.name))
      .map((l) => l.repoId);
    const toConfirm = lacking.filter((l) => !retire.includes(l.repoId));
    // Each its turn: a row that cannot be confirmed does not stand before the rest for ever.
    const order = rotated(toConfirm, unit.ask.tries * run.options.confirmCap);
    let left = 0;
    for (const [i, row] of order.entries()) {
      if (i >= run.options.confirmCap) {
        left += order.length - i;
        break;
      }
      const gone = yield* Effect.result(confirmGone(run, id, row));
      if (Result.isFailure(gone)) {
        if (stopping(gone.failure)) return yield* failed(run, unit.ask, gone.failure);
        left++;
        continue;
      }
      if (gone.success) retire.push(row.repoId);
      // Still the installation's: the listing missed it, and is read again.
      else left++;
    }
    const answered = new Set([...listedIds, ...retire]);
    const settled = left === 0 ? asks : unit.covered.filter((c) => answered.has(c.repoId));
    // Rows left to confirm: its own ask read again at once if this read retired something; else
    // a try. The asks it carried and did not answer are due just after, to be served alone.
    const progress = retire.length > 0;
    const carried = unit.covered.filter((c) => !settled.includes(c));
    const kept = [
      ...(settled.includes(unit.ask)
        ? []
        : [
            {
              asks: [unit.ask],
              until: progress ? run.now + 1 : run.now + backoff(unit.ask.tries),
              tried: !progress,
            },
          ]),
      ...(carried.length === 0 ? [] : [{ asks: carried, until: run.now + 1, tried: false }]),
    ];
    if (left > 0) {
      yield* Effect.logWarning("a listing lacked repositories GitHub did not confirm gone").pipe(
        Effect.annotateLogs({ installation: id, left, retired: retire.length }),
      );
    }
    const wrote = yield* own(
      run,
      unit.ask,
      run.store.writeInstallation(
        holder,
        id,
        { repos: repos.map((r) => shown(r, configured.success)), retire },
        settled,
        run.now,
        kept,
      ),
    );
    if (Result.isFailure(wrote)) return wrote.failure;
    return left > 0 && !progress ? RETRIED : ({ _tag: "Written" } as const);
  });

/** Reads one repository, by its row's name; anything else asks for the installation. */
export const serveRepository = (run: Run, unit: Unit): Effect.Effect<Served, StoreError> =>
  Effect.gen(function* () {
    const { installationId, repoId } = unit.ask;
    const holder = run.options.holder;
    const escalate = Effect.as(run.d1.call(run.store.escalate(holder, unit.ask, run.now)), {
      _tag: "Escalated",
    } as const);
    // GitHub's 404 says what one read can: the installation's listing decides. A rate limit or
    // the budget stops the run. Another failure is a try, once: failing again (a suspended
    // installation's token, say), the installation's read decides.
    const onFailure = (e: GitHubError) =>
      e instanceof GitHubNotFound || (unit.ask.tries > 0 && !stopping(e))
        ? escalate
        : failed(run, unit.ask, e);
    const name = Option.flatMap(unit.name, RepoName.parse);
    if (Option.isNone(name)) return yield* escalate;
    const repo = yield* Effect.result(run.gh.repository(installationId, name.value));
    if (Result.isFailure(repo)) return yield* onFailure(repo.failure);
    // The name answers for another repository now: the installation decides.
    if (repo.success.repoId !== repoId) return yield* escalate;
    const owner = yield* Effect.result(run.gh.installationOf(repo.success.name));
    if (Result.isFailure(owner)) return yield* onFailure(owner.failure);
    // GitHub, as the App, puts it in no installation, or in another.
    if (Option.isNone(owner.success) || owner.success.value.id !== installationId) {
      return yield* escalate;
    }
    // GitHub, as the App, showed the installation: a sighting of it, written at once.
    const seen = yield* own(
      run,
      unit.ask,
      run.store.sighted(holder, alive(owner.success.value), [], run.now),
    );
    if (Result.isFailure(seen)) return seen.failure;
    const configured = yield* Effect.result(run.gh.configured(installationId, [repo.success]));
    if (Result.isFailure(configured)) return yield* onFailure(configured.failure);
    if (configured.success.missing.has(repoId)) return yield* escalate;
    const wrote = yield* own(
      run,
      unit.ask,
      run.store.writeRepository(
        holder,
        installationId,
        shown(repo.success, configured.success),
        unit.ask,
        run.now,
      ),
    );
    if (Result.isFailure(wrote)) return wrote.failure;
    return { _tag: wrote.success ? "Written" : "Escalated" } as const;
  });

/** How to serve each kind of unit: the run's, or for a test, a broken one. */
export interface Serve {
  readonly installation: (run: Run, unit: Unit) => Effect.Effect<Served, StoreError>;
  readonly repository: (run: Run, unit: Unit) => Effect.Effect<Served, StoreError>;
}

export const SERVE: Serve = { installation: serveInstallation, repository: serveRepository };

/** How a run ended. */
export interface Drained {
  /** Another run held it: nothing was done. */
  readonly held: boolean;
  readonly written: number;
  readonly retired: number;
  readonly escalated: number;
  readonly retried: number;
  /** Installations too large to read, with their sizes: each a try, logged. */
  readonly tooLarge: ReadonlyArray<{ readonly installationId: number; readonly total: number }>;
  /** Asks may be left due: a budget, a rate limit, or the run's own end stopped it. */
  readonly more: boolean;
  /** The run stopped at a rate limit, which lifts then. */
  readonly rateLimitedUntil: Option.Option<DateTime.Utc>;
  /** The run stopped at its GitHub budget, or its D1 budget. */
  readonly budgetSpent: boolean;
  /** Requests to GitHub and calls to D1 the run made. */
  readonly requests: number;
  readonly d1Calls: number;
}

/**
 * A run failed: at D1 (what it wrote, with the asks it served, stays; the rest are as they were),
 * or because its App is not discovery's, when it did nothing at all.
 */
export class DrainFailed extends Schema.TaggedError<DrainFailed>()("DrainFailed", {
  reason: Schema.String,
}) {}

/** What a run as another App says, loudly. */
export const otherApp = (stored: number, running: number) =>
  `discovery's App is GitHub App ${stored}; this run is App ${running}, and does nothing. ` +
  "If the App was changed on purpose, delete the row of `reread_app` in the workspace database " +
  "(`DELETE FROM reread_app`): the next run confirms its App, and every installation of the old " +
  "App is gone to it";

/** The statement an operator runs to keep `appId` as discovery's App by hand. */
export const claimByHand = (appId: number) =>
  `INSERT INTO reread_app (id, app_id) VALUES (1, ${appId})`;

/** What a first run says when its App lists none of the installations the workspace knows. */
export const unconfirmed = (appId: number, known: number) =>
  `GitHub App ${appId} lists none of the ${known} installations this workspace knows and has not ` +
  `seen gone in its first ${CONFIRM_PAGES} pages of installations, and nothing was done: its ` +
  "credentials are not this workspace's App. If they are (its installations past those pages, " +
  "or the workspace's all uninstalled), keep it by hand in the workspace database: " +
  `\`${claimByHand(appId)}\``;

/** How confirming a first run's App went. */
export type Confirmed =
  | { readonly _tag: "Claimed" }
  | { readonly _tag: "Refused"; readonly reason: string }
  | { readonly _tag: "Stopped"; readonly until: Option.Option<DateTime.Utc> };

/**
 * A first run, no App kept: keeps its App once that App lists an installation the workspace
 * knows (any of the first `CONFIRM_PAGES` pages), or the workspace knows none. Else it refuses:
 * credentials of another App, which would see every tenant as not found. Writes nothing but the
 * App's id.
 */
export const confirmApp = (
  gh: Installations["Service"],
  store: Discovered["Service"],
  holder: string,
  call: <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (self) => self,
) =>
  Effect.gen(function* () {
    const known = new Set(yield* call(store.known));
    if (known.size > 0) {
      let seen = false;
      for (let page = 1; page <= CONFIRM_PAGES && !seen; page++) {
        const read = yield* Effect.result(gh.page(page));
        if (Result.isFailure(read)) {
          const e = read.failure;
          if (e instanceof GitHubRateLimited) {
            return { _tag: "Stopped", until: Option.some(e.until) } satisfies Confirmed;
          }
          if (isBudgetExceeded(e))
            return { _tag: "Stopped", until: Option.none() } satisfies Confirmed;
          return {
            _tag: "Refused",
            reason: `installations page ${page}: ${e._tag}`,
          } satisfies Confirmed;
        }
        seen = read.success.installations.some((i) => known.has(i.id));
        if (read.success.last) break;
      }
      if (!seen)
        return { _tag: "Refused", reason: unconfirmed(gh.appId, known.size) } satisfies Confirmed;
    }
    yield* call(store.claimApp(holder, gh.appId));
    return { _tag: "Claimed" } satisfies Confirmed;
  });

/** One run at `now`, served by `serve`. */
export const drainWith = (
  now: number,
  options: DrainOptions,
  serve: Serve = SERVE,
): Effect.Effect<Drained, DrainFailed, Installations | Discovered> =>
  Effect.suspend(() => {
    const counter: Counter = { count: 0, limit: options.budget };
    return Effect.gen(function* () {
      if (
        options.unitsPerCall < 1 ||
        options.unitsPerCall > MAX_UNITS ||
        options.covered < 0 ||
        options.covered > MAX_COVERED
      ) {
        return yield* new DrainFailed({ reason: "a run's sizes past what the store takes" });
      }
      const gh = yield* Installations;
      const store = yield* Discovered;
      const d1 = new D1Calls(options.d1Budget);
      const tooLarge: Array<{ installationId: number; total: number }> = [];
      const tally = { written: 0, retired: 0, escalated: 0, retried: 0 };
      const ended = (more: boolean, until: Option.Option<DateTime.Utc>, budgetSpent: boolean) =>
        ({
          held: false,
          ...tally,
          tooLarge,
          more,
          rateLimitedUntil: until,
          budgetSpent,
          requests: counter.count,
          d1Calls: d1.used,
        }) satisfies Drained;

      const hold = yield* Effect.mapError(
        d1.call(store.hold(options.holder, gh.appId, now, now + options.holdMs)),
        (e) => new DrainFailed({ reason: e.message }),
      );
      if (hold._tag === "OtherApp") {
        const reason = otherApp(hold.appId, gh.appId);
        yield* Effect.logError(reason);
        return yield* new DrainFailed({ reason });
      }
      if (hold._tag === "Busy") return { ...ended(false, Option.none(), false), held: true };

      let first = true;
      const body = Effect.gen(function* () {
        if (hold._tag === "Unclaimed") {
          const confirmed = yield* confirmApp(gh, store, options.holder, (e) => d1.call(e));
          if (confirmed._tag === "Stopped") {
            return ended(true, confirmed.until, Option.isNone(confirmed.until));
          }
          if (confirmed._tag === "Refused") {
            yield* Effect.logError(confirmed.reason);
            return yield* new DrainFailed({ reason: confirmed.reason });
          }
        }
        while (true) {
          if (d1.left < UNIT_D1 + 1) return ended(true, Option.none(), true);
          const units = yield* d1.call(store.due(now, options.unitsPerCall, options.covered));
          if (units.length === 0) return ended(false, Option.none(), false);
          for (const unit of units) {
            if (d1.left < UNIT_D1) return ended(true, Option.none(), true);
            const run: Run = { gh, store, now, d1, options, first, tooLarge };
            first = false;
            const served = yield* (unit.ask.repoId === 0 ? serve.installation : serve.repository)(
              run,
              unit,
            );
            switch (served._tag) {
              case "Written":
                tally.written++;
                break;
              case "Retired":
                tally.retired++;
                break;
              case "Escalated":
                tally.escalated++;
                break;
              case "Retried":
                tally.retried++;
                break;
              case "Stop":
                return ended(true, served.until, Option.isNone(served.until));
            }
          }
        }
      });
      return yield* body.pipe(
        // Bounded: a release that never answers would hold whatever waits on the run's end. A
        // lease not let go ends at its own time.
        Effect.ensuring(
          Effect.ignore(
            Effect.timeoutOption(
              Effect.interruptible(d1.call(store.release(options.holder))),
              Duration.millis(RELEASE_MS),
            ),
          ),
        ),
        // The release counted too.
        Effect.map((d) => ({ ...d, d1Calls: d1.used })),
        Effect.mapError((e) =>
          e instanceof DrainFailed ? e : new DrainFailed({ reason: e.message }),
        ),
      );
    }).pipe(Effect.provideService(RequestCount, counter));
  });

/** One run, within `RUN_BUDGET` and `D1_BUDGET`, at the time read once here: what a cron calls. */
export const drain: Effect.Effect<Drained, DrainFailed, Installations | Discovered> =
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    drainWith(now, { ...DEFAULTS, holder: crypto.randomUUID() }),
  );

/**
 * `drain`, holding the one run for `holdMs` rather than `HOLD_MS`: for a run its caller cuts
 * short, as one after a delivery is, so a run the platform kills keeps the next out only that
 * long. The caller must stop the run within `holdMs`: a run still going after it may meet
 * another holding the run, whose batches its own guard then keeps out.
 */
export const drainHolding = (
  holdMs: number,
): Effect.Effect<Drained, DrainFailed, Installations | Discovered> =>
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    drainWith(now, { ...DEFAULTS, holdMs, holder: crypto.randomUUID() }),
  );
