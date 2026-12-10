// One bounded run that serves the asks: the reads of `discover_once` and `follow_renames` in
// `crates/mergepatrol/src/queue.rs`, for one installation or one repository at a time.
//
// A run, in order: hold the one run (another holds it: nothing done); then, while both budgets
// last, take up to `UNITS_PER_CALL` due asks (an installation's with the asks of its repositories
// it answers too), and serve each; let the run go. Each ask is served at most once a run.
//
// An installation's read, as the App: `GET /app/installations/{id}`.
// - 404: it is gone. Its secrets, settings and account are forgotten (`forgetInstallation`, a
//   bounded call, again until none remain), its live repositories retired, the asks settled.
// - Suspended: its account is written; its repositories cannot be read and stay as they are.
// - Otherwise, as the installation: every repository it has (`repositories`, whole or failed) and
//   which have the config file (`configured`), written as its listing in one batch with the asks
//   it served. What the listing lacks is retired.
// One repository's read: the installation that has it, as the App (`installationOf`); only when
// that is the installation asked for, the repository as that installation and its config file,
// written in one batch with its ask. Any other answer, or a failure, asks for the installation
// instead: one repository's read never retires anything, so GitHub's whole listing decides.
//
// Failures: a rate limit, or the GitHub budget spent, ends the run there; the ask being served is
// left as it was, due as before, so the next run starts with it. Another failure of an
// installation's read is a try: the ask, and the asks it carried, wait `backoff(tries)` and go
// behind the rest. A failure to read or write D1 ends the run; nothing is settled that was not
// written.
//
// Bounded: GitHub, `RUN_BUDGET` requests (each retry, redirect hop and token mint counted, as the
// sweep counts them); D1, `D1_BUDGET` calls (each statement or batch). Each unit costs at most one
// D1 call but a forgetting, which takes one call per `FORGET_LIMIT` rows of each table and one to
// settle, and stops with two left; a unit starts only with `UNIT_D1` calls left. The first unit
// of a run has the whole GitHub budget, more than the largest read (152 requests, `Installations`'
// header), so a run serves at least one ask unless GitHub refuses it.
import {
  type Counter,
  type GitHubError,
  GitHubRateLimited,
  Installations,
  isBudgetExceeded,
  type ListedRepo,
  RequestCount,
} from "@mergeloop/github";
import type { StoreError } from "@mergeloop/store/errors";
import {
  type Asked,
  type AskKey,
  Discovered,
  Retention,
  type Shown,
  type Unit,
  type Workspace,
} from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** The most requests to GitHub one run sends, every retry, redirect hop and token mint counted. */
export const RUN_BUDGET = 400;

/** The most calls to D1 one run makes, each statement or batch one. */
export const D1_BUDGET = 100;

/**
 * The D1 calls a unit needs left to start: its write (for a gone installation, one
 * `forgetInstallation` and the settling), and the run's release. A run with `D1_BUDGET` of at
 * least `2 + UNIT_D1` (its hold and one `due`) can serve one.
 */
export const UNIT_D1 = 3;

/** How many due asks one call takes. */
export const UNITS_PER_CALL = 20;

/** How long a run holds the one run: past a Worker's longest, a cron's 15 minutes. */
export const HOLD_MS = 20 * 60 * 1000;

/** Rows of each table one `forgetInstallation` call deletes. */
export const FORGET_LIMIT = 1000;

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

/** What a run serves with: its services, its time, and its D1 calls. */
export interface Run {
  readonly gh: Installations["Service"];
  readonly store: Discovered["Service"];
  readonly retention: Retention["Service"];
  readonly now: number;
  readonly d1: D1Calls;
}

/** How serving a unit ended. */
export type Served =
  | { readonly _tag: "Written" }
  | { readonly _tag: "Forgotten" }
  /** One repository's read asked for its installation instead. */
  | { readonly _tag: "Escalated" }
  /** Failed: a try, and later. */
  | { readonly _tag: "Retried" }
  /** The run must end here, the unit's asks as they were. */
  | { readonly _tag: "Stop"; readonly until: Option.Option<DateTime.Utc> };

/** The unit's read failed with `e`: end the run, or let the asks wait their turn again. */
export const failed = (
  run: Run,
  asks: ReadonlyArray<Asked>,
  e: GitHubError,
): Effect.Effect<Served, StoreError> => {
  if (e instanceof GitHubRateLimited) {
    return Effect.succeed({ _tag: "Stop", until: Option.some(e.until) });
  }
  if (isBudgetExceeded(e)) return Effect.succeed({ _tag: "Stop", until: Option.none() });
  const tries = Math.max(0, ...asks.map((a) => a.tries));
  return Effect.as(
    Effect.andThen(
      Effect.logWarning("could not read an installation again").pipe(
        Effect.annotateLogs({ installation: asks[0]?.installationId, error: e._tag }),
      ),
      run.d1.call(run.store.retry(asks, run.now + backoff(tries))),
    ),
    { _tag: "Retried" } as const,
  );
};

const workspace = (info: {
  readonly id: number;
  readonly account: string;
  readonly accountType: string;
  readonly avatarUrl: string;
}): Workspace => ({
  installationId: info.id,
  account: info.account,
  accountType: info.accountType,
  avatarUrl: info.avatarUrl,
});

const shown = (repo: ListedRepo, withConfig: ReadonlySet<number>): Shown => ({
  repoId: repo.repoId,
  name: repo.name,
  private: repo.private,
  hasConfig: withConfig.has(repo.repoId),
});

/** Reads the installation whole, and writes what it read with the asks it served. */
export const serveInstallation = (run: Run, unit: Unit): Effect.Effect<Served, StoreError> =>
  Effect.gen(function* () {
    const id = unit.ask.installationId;
    const asks = [unit.ask, ...unit.covered];
    const found = yield* Effect.result(run.gh.installation(id));
    if (Result.isFailure(found)) return yield* failed(run, asks, found.failure);
    if (Option.isNone(found.success)) {
      // GitHub, asked as the App, says it does not exist. Each call leaves room for the
      // settling and the release; the rest is next run's, whose read says the same again.
      while (true) {
        if (run.d1.left < UNIT_D1) return { _tag: "Stop", until: Option.none() } as const;
        const swept = yield* run.d1.call(
          run.retention.forgetInstallation(id, run.now, FORGET_LIMIT),
        );
        if (swept.remaining === 0) break;
      }
      yield* run.d1.call(run.store.settle(asks, run.now));
      return { _tag: "Forgotten" } as const;
    }
    const info = found.success.value;
    if (info.suspended) {
      yield* run.d1.call(
        run.store.writeInstallation(workspace(info), Option.none(), asks, run.now),
      );
      return { _tag: "Written" } as const;
    }
    const repos = yield* Effect.result(run.gh.repositories(id));
    if (Result.isFailure(repos)) return yield* failed(run, asks, repos.failure);
    const configured = yield* Effect.result(run.gh.configured(id, repos.success));
    if (Result.isFailure(configured)) return yield* failed(run, asks, configured.failure);
    // One GitHub could not show by its node a moment after listing it is listed all the same,
    // without the file, as the Rust's `have_file` says of a repo it cannot show.
    const listing = repos.success.map((r) => shown(r, configured.success.withConfig));
    yield* run.d1.call(
      run.store.writeInstallation(workspace(info), Option.some(listing), asks, run.now),
    );
    return { _tag: "Written" } as const;
  });

/** Reads one repository, as the installation that has it; anything else asks for the installation. */
export const serveRepository = (run: Run, unit: Unit): Effect.Effect<Served, StoreError> =>
  Effect.gen(function* () {
    const { installationId, repoId } = unit.ask;
    const escalate = Effect.as(run.d1.call(run.store.escalate(unit.ask, run.now)), {
      _tag: "Escalated",
    } as const);
    const stopOrEscalate = (e: GitHubError) =>
      e instanceof GitHubRateLimited || isBudgetExceeded(e) ? failed(run, [unit.ask], e) : escalate;
    const owner = yield* Effect.result(run.gh.installationOf(repoId));
    if (Result.isFailure(owner)) return yield* stopOrEscalate(owner.failure);
    // GitHub, as the App, puts it in no installation, or in another: the installation's listing
    // decides what this one has.
    if (Option.getOrUndefined(owner.success) !== installationId) return yield* escalate;
    const repo = yield* Effect.result(run.gh.repository(installationId, repoId));
    if (Result.isFailure(repo)) return yield* stopOrEscalate(repo.failure);
    const configured = yield* Effect.result(run.gh.configured(installationId, [repo.success]));
    if (Result.isFailure(configured)) return yield* stopOrEscalate(configured.failure);
    if (configured.success.missing.has(repoId)) return yield* escalate;
    const wrote = yield* run.d1.call(
      run.store.writeRepository(
        installationId,
        shown(repo.success, configured.success.withConfig),
        unit.ask,
        run.now,
      ),
    );
    return { _tag: wrote ? "Written" : "Escalated" } as const;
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
  readonly forgotten: number;
  readonly escalated: number;
  readonly retried: number;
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

/** A run failed at D1: what it wrote, with the asks it served, stays; the rest are as they were. */
export class DrainFailed extends Schema.TaggedError<DrainFailed>()("DrainFailed", {
  reason: Schema.String,
}) {}

export interface DrainOptions {
  readonly budget: number;
  readonly d1Budget: number;
  readonly holdMs: number;
  /** Who holds the run: a fresh id each run. */
  readonly holder: string;
}

/** One run at `now`, served by `serve`. */
export const drainWith = (
  now: number,
  options: DrainOptions,
  serve: Serve = SERVE,
): Effect.Effect<Drained, DrainFailed, Installations | Discovered | Retention> =>
  Effect.suspend(() => {
    const counter: Counter = { count: 0, limit: options.budget };
    return Effect.gen(function* () {
      const run: Run = {
        gh: yield* Installations,
        store: yield* Discovered,
        retention: yield* Retention,
        now,
        d1: new D1Calls(options.d1Budget),
      };
      const tally = { written: 0, forgotten: 0, escalated: 0, retried: 0 };
      const ended = (more: boolean, until: Option.Option<DateTime.Utc>, budgetSpent: boolean) =>
        ({
          held: false,
          ...tally,
          more,
          rateLimitedUntil: until,
          budgetSpent,
          requests: counter.count,
          d1Calls: run.d1.used,
        }) satisfies Drained;

      const held = yield* run.d1.call(run.store.hold(options.holder, now, now + options.holdMs));
      if (!held) return { ...ended(false, Option.none(), false), held: true, d1Calls: run.d1.used };

      const body = Effect.gen(function* () {
        const skip: Array<AskKey> = [];
        while (true) {
          if (run.d1.left < UNIT_D1 + 1) return ended(true, Option.none(), true);
          const units = yield* run.d1.call(run.store.due(now, UNITS_PER_CALL, skip));
          if (units.length === 0) return ended(false, Option.none(), false);
          for (const unit of units) {
            if (run.d1.left < UNIT_D1) return ended(true, Option.none(), true);
            skip.push(unit.ask, ...unit.covered);
            const served = yield* (unit.ask.repoId === 0 ? serve.installation : serve.repository)(
              run,
              unit,
            );
            switch (served._tag) {
              case "Written":
                tally.written++;
                break;
              case "Forgotten":
                tally.forgotten++;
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
        Effect.ensuring(Effect.ignore(run.d1.call(run.store.release(options.holder)))),
        // The release counted too.
        Effect.map((d) => ({ ...d, d1Calls: run.d1.used })),
      );
    }).pipe(
      Effect.mapError((e) => new DrainFailed({ reason: e.message })),
      Effect.provideService(RequestCount, counter),
    );
  });

/** One run, within `RUN_BUDGET` and `D1_BUDGET`, at the time read once here: what a cron calls. */
export const drain: Effect.Effect<Drained, DrainFailed, Installations | Discovered | Retention> =
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    drainWith(now, {
      budget: RUN_BUDGET,
      d1Budget: D1_BUDGET,
      holdMs: HOLD_MS,
      holder: crypto.randomUUID(),
    }),
  );
