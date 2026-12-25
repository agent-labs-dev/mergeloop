// The Worker's bounded runs as the GitHub App: discovery's `drain` and `scan`, the webhooks'
// `sweep`, each on a cron of its own, and the drain once more after a delivery that asked for a
// reread (`Webhooks.ts`); and billing's seat sync and fair-use prune, on their own, which need
// no App.
//
// Each scheduled run is one bounded run, within a time limit shorter than its schedule's
// interval, and logged, its failure too: Alchemy's cron source swallows a failure, so a run
// that is not logged here is not seen. Overlapping invocations are safe: `drain` and `scan` hold
// discovery's lease (`Discovered.hold`), so a second finds it held and does nothing; the sweep
// holds its own (`Redeliveries.hold`, `SWEEP_ONCE`), past its 4-minute limit and well under its
// interval, and every write it makes carries it: two sweeps at once would each count a try of
// the same delivery.
//
// Subrequests, worst case, each invocation against Workers Paid's 10,000 (`Hosted.ts`):
// - drain: `RUN_BUDGET` 400 to GitHub, `D1_BUDGET` 100 to D1, the App's credentials 1: 501.
// - scan: `SCAN_BUDGET` 100 to GitHub; D1, `SCAN_PAGES + 3` and a first run's two for its App;
//   the App's credentials 1: 156.
// - sweep: its `RUN_BUDGET` 100 to GitHub, 48 to D1, its hold and release 2, the webhook secret
//   and the App's credentials 2: 152.
// - start: `START_BUDGET` 400 to the repos' objects, its cursor's object 2, and a page or two
//   of D1.
// - a delivery: the secret 1, its object 1, its asks 1 (`MAX_ASKS` a statement; a delivery asks
//   for one), then the drain after it, 501: 504. At most one such drain runs in an isolate at a
//   time, and none for a delivery its object had applied already.
// - seats: `SYNC_CALLS` 63 to Stripe, 46 to D1 (`billing.ts`): 109. Off (no Stripe), none. Its
//   budget starts before its hold (`StripeLedger.holdSeatSync`, `SYNC_HOLD_MS`) and ends before
//   it; every write carries the hold, and its release is bounded, so two never set one
//   subscription's seats in turn.
// - prune: `PRUNE_BATCHES` 20 to D1. Two at once delete different rows, or none.

import * as Cloudflare from "@alchemy.run/cloudflare";
import { pruneCounts } from "@mergeloop/billing";
import { drain, drainHolding, RELEASE_MS, scan } from "@mergeloop/discovery";
import { App, Hooks, Installations, User } from "@mergeloop/github";
import { syncSeats } from "@mergeloop/handlers";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import { sweep } from "@mergeloop/webhooks";
import { Redeliveries, type RepoCursor, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { queueSwitchAtRuntime } from "./Hosted.ts";
import { RepoQueues } from "./RepoQueues.ts";

/** A run could not start as the App: its credentials did not read, or its key did not import. */
export class AppUnavailable extends Data.TaggedError("AppUnavailable")<{
  readonly reason: string;
}> {}

const decodeCredentials = Schema.decodeUnknownEffect(Schema.fromJsonString(User.AppCredentials));

/**
 * `run`, as the App the vault keeps: `None`, logged, before the App exists. The credentials are
 * read each run, as the vault's webhook secret is, so an App made or changed takes at once.
 */
export const asApp = <A, E, R>(run: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const vault = yield* Vault;
    const stored = yield* Effect.mapError(
      vault.get(Scope.instance, GITHUB_APP),
      (e) => new AppUnavailable({ reason: `the vault: ${e._tag}` }),
    );
    if (Option.isNone(stored)) {
      yield* Effect.logInfo("no GitHub App yet: nothing to run");
      return Option.none<A>();
    }
    // The parse error would quote the JSON, which holds the App's secrets.
    const creds = yield* Effect.mapError(
      decodeCredentials(Redacted.value(stored.value.value)),
      () => new AppUnavailable({ reason: "the stored GitHub App does not parse" }),
    );
    // A key that does not import is the App's failure, not the run's.
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const app = yield* Effect.mapError(
          Layer.build(App.layer({ appId: creds.id, privateKey: creds.pem })),
          (e) => new AppUnavailable({ reason: e.reason }),
        );
        return Option.some(yield* Effect.provide(run, app));
      }),
    );
  });

/** One scheduled run: its cron, the time it may take, and the run. */
export interface Run<R> {
  readonly cron: string;
  readonly limit: Duration.Duration;
  readonly run: Effect.Effect<unknown, unknown, R>;
}

/**
 * The drain serves what deliveries and the scan asked for: every two minutes, so an ask a
 * delivery's own drain did not reach waits at most that. Ten minutes at most, under its lease's
 * twenty, so the run lets the lease go itself.
 */
export const DRAIN = {
  cron: "*/2 * * * *",
  limit: Duration.minutes(10),
  run: asApp(drain.pipe(Effect.provide(Installations.layer, { local: true }))),
};

/**
 * The scan asks for every installation, for the deliveries that were lost: hourly, at a minute
 * no other run starts on.
 */
export const SCAN = {
  cron: "17 * * * *",
  limit: Duration.minutes(10),
  run: asApp(scan.pipe(Effect.provide(Installations.layer, { local: true }))),
};

/**
 * How long a sweep holds the one sweep: its 4-minute limit, and its release's bound, with 25
 * seconds to spare before the next start, 5 minutes after it: a release that fails and a cron
 * that fires a little early still find the hold over.
 */
export const SWEEP_HOLD_MS = 4 * 60_000 + 35_000;

/**
 * One sweep, holding the one sweep (`Redeliveries.hold`) for `SWEEP_HOLD_MS` under a holder of
 * its own: another found holding it does nothing. Every write the sweep makes carries the hold
 * (`Redeliveries.heldBy`), so a sweep that outlives it, and whose hold the next has taken,
 * writes nothing more. Its release is bounded: past it, the hold ends at its own time.
 */
export const SWEEP_ONCE = Effect.gen(function* () {
  const store = yield* Redeliveries;
  const now = yield* Clock.currentTimeMillis;
  const holder = crypto.randomUUID();
  if (!(yield* store.hold(holder, now, now + SWEEP_HOLD_MS))) {
    yield* Effect.logInfo("another sweep is running: this one does nothing");
    return { held: true } as const;
  }
  return yield* sweep.pipe(
    Effect.provideService(Redeliveries, store.heldBy(holder)),
    Effect.ensuring(
      Effect.ignore(
        Effect.timeoutOption(
          Effect.interruptible(store.release(holder)),
          Duration.millis(RELEASE_MS),
        ),
      ),
    ),
  );
});

/** The sweep has GitHub send failed deliveries again: every five minutes, as the Rust's loop. */
export const SWEEP = {
  cron: "*/5 * * * *",
  limit: Duration.minutes(4),
  run: asApp(SWEEP_ONCE.pipe(Effect.provide(Hooks.layer, { local: true }))),
};

/** The drain after a delivery: within the 30 seconds workerd keeps `waitUntil` work after it. */
export const AFTER_DELIVERY = Duration.seconds(20);

/**
 * How long the drain after a delivery holds discovery's one run: a little over its own limit,
 * so a run the platform kills keeps the scheduled drains and scans out that long, not the
 * twenty minutes a cron's run holds.
 */
export const HOLD_AFTER_DELIVERY_MS = 30_000;

/** The drain after a delivery, holding the run for `HOLD_AFTER_DELIVERY_MS`. */
export const DRAIN_AFTER_DELIVERY = asApp(
  drainHolding(HOLD_AFTER_DELIVERY_MS).pipe(Effect.provide(Installations.layer, { local: true })),
);

/**
 * `run`, once: within `limit`, after which it is interrupted (a drain or a scan lets its lease
 * go as it stops), and logged however it ends. Never fails.
 */
export const once = <R>(
  name: string,
  run: Effect.Effect<unknown, unknown, R>,
  limit: Duration.Duration,
) =>
  run.pipe(
    Effect.timeoutOption(limit),
    Effect.flatMap((done) =>
      Option.isSome(done)
        ? Effect.logInfo(`${name}: done`).pipe(Effect.annotateLogs({ result: done.value }))
        : Effect.logWarning(`${name}: stopped at its time limit`).pipe(
            Effect.annotateLogs({ limitMs: Duration.toMillis(limit) }),
          ),
    ),
    Effect.catchCause((cause) =>
      Effect.logError(`${name}: failed`).pipe(Effect.annotateLogs({ cause })),
    ),
  );

/** At most the repos' objects one start run asks: each a subrequest. */
export const START_BUDGET = 400;
/** At most the repos of one installation a run asks: each first alarm mints that App a token. */
export const START_PER_INSTALLATION = 100;
/** How often the start run comes: its cron's interval. */
export const START_EVERY_MS = 10 * 60_000;
/** How far apart one installation's first alarms come: its starts spread over the interval. */
export const START_SPACING_MS = START_EVERY_MS / START_PER_INSTALLATION;

/** A place in `reposOn`'s order, as the start run keeps it: none before the first repo. */
const encodeCursor = (c: RepoCursor) => JSON.stringify([c.installationId, c.name]);
const decodeCursor = (s: string): Option.Option<RepoCursor> => {
  if (s === "") return Option.none();
  const [installationId, name] = JSON.parse(s) as [number, string];
  return Option.some({ installationId, name });
};

/**
 * The queues of the repos that are on, started where one has no alarm (`RepoQueues.start`): at
 * cutover, what deliveries recorded while the switch was off, and a repo no delivery reached, as
 * one whose PRs the Rust had queued; after it, a repo whose alarm was lost. With the switch off,
 * nothing.
 *
 * A run reads on from where the last stopped (`startCursor`), in `reposOn`'s order, by
 * installation then name, and asks at most `START_BUDGET` objects, and at most
 * `START_PER_INSTALLATION` of one installation: there it stops, for the next run to go on. Each
 * of one installation's first alarms comes `START_SPACING_MS` after the one before, so an
 * installation's App mints at most ten tokens a minute for them, far under GitHub's secondary
 * limits. Past the last repo, the next run starts again from the first.
 */
export const startQueues = Effect.gen(function* () {
  if (!(yield* queueSwitchAtRuntime)) return { off: true } as const;
  const workspaces = yield* Workspaces;
  const queues = yield* RepoQueues;
  let after = decodeCursor(yield* queues.startCursor);
  const asked: Array<readonly [number, number]> = [];
  const perInstallation = new Map<number, number>();
  let full = false;
  while (!full && asked.length < START_BUDGET) {
    const page = yield* workspaces.reposOn(START_BUDGET, after);
    for (const r of page.rows) {
      const n = perInstallation.get(r.installationId) ?? 0;
      if (asked.length >= START_BUDGET || n >= START_PER_INSTALLATION) {
        full = true;
        break;
      }
      perInstallation.set(r.installationId, n + 1);
      asked.push([r.repoId, n * START_SPACING_MS]);
      after = Option.some({ installationId: r.installationId, name: r.repo.toString() });
    }
    if (Option.isNone(page.next)) {
      // The end of the list: the next run starts again from the first repo.
      if (!full) after = Option.none();
      break;
    }
  }
  const counts = { started: 0, armed: 0, refused: 0, off: 0, failed: 0 };
  yield* Effect.forEach(
    asked,
    ([id, delayMs]) =>
      queues.start(id, delayMs).pipe(
        Effect.match({
          onFailure: () => void counts.failed++,
          onSuccess: (started) => void counts[started]++,
        }),
      ),
    { concurrency: 8, discard: true },
  );
  yield* queues.setStartCursor(Option.match(after, { onNone: () => "", onSome: encodeCursor }));
  return { asked: asked.length, installations: perInstallation.size, ...counts };
});

/** The start run: every ten minutes, at minute 3 of each ten. */
export const START = {
  cron: "3-59/10 * * * *",
  limit: Duration.minutes(5),
  run: startQueues,
};

/** A run on a schedule: its name in the log, its cron, its limit, and the run. */
export interface Scheduled<R> {
  readonly name: string;
  readonly cron: string;
  readonly limit: Duration.Duration;
  readonly run: Effect.Effect<unknown, unknown, R>;
}

/** Billing's seats, set in Stripe where they changed: every minute, as the Rust's loop. */
export const SEATS = {
  cron: "* * * * *",
  limit: Duration.seconds(45),
  run: syncSeats,
};

/** The fair-use counts older than a day, deleted: hourly, as the Rust's prune loop. */
export const PRUNE = {
  cron: "41 * * * *",
  limit: Duration.seconds(45),
  run: pruneCounts,
};

/** The Worker's scheduled runs, each on its own cron. */
export const CRONS = [
  { name: "drain", ...DRAIN },
  { name: "scan", ...SCAN },
  { name: "sweep", ...SWEEP },
  { name: "seats", ...SEATS },
  { name: "prune", ...PRUNE },
  { name: "start", ...START },
] as const;

/**
 * Registers each of `crons` on its own schedule: bound to the Worker at plan, and at run time
 * each invocation of a cron runs its own run once (`once`), on `context`.
 */
export const registerCrons = <R>(crons: ReadonlyArray<Scheduled<R>>, context: Context.Context<R>) =>
  Effect.forEach(
    crons,
    (c) =>
      Cloudflare.Workers.cron(c.cron, () =>
        once(c.name, c.run, c.limit).pipe(Effect.provide(context)),
      ),
    { discard: true },
  );
