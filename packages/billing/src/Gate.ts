// The queue's billing gate, ported from `Billing::{gate, queued, job, job_not_run}` in
// `crates/billing/src/lib.rs`. Private repos need a live subscription; public ones are free within
// a fair-use hour per workspace. Self-hosted, billing is off: `QueueBilling.off`.
//
// Differs from the Rust on purpose:
// - Each count names its key (the PR's enqueue, the job), so a replayed start or a retried step
//   counts once; the Rust counts every call, and takes a job back by its second alone.
// - A job is taken back only when the proxy's record says the provider would not run it, not when
//   the job says so of itself; and a start told again after that is not counted again.
// A plan it cannot read is `BillingUnavailable`, never an answer: as in the Rust, the loop's tick
// for the repo fails and runs again at the next poll; nothing merges, and nothing is held under a
// reason that is not so.
import { type Hold, Metered } from "@mergeloop/core";
import type { StoreError } from "@mergeloop/store/errors";
import { History } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export const PRICE_USD = 15;
export const TRIAL_DAYS = 14;
export const FAIR_USE_PRS = 100;
export const FAIR_USE_JOBS = 50;
/** The window the gate counts in: the last hour. */
export const FAIR_USE_WINDOW_MS = 60 * 60 * 1000;
const HOUR = FAIR_USE_WINDOW_MS;

/** What the gate reads of a subscription: Stripe's status, and when its trial ends (ms). */
export interface Plan {
  readonly status: string;
  readonly trialEnd: Option.Option<number>;
}

/** Whether a workspace's private repos queue. */
export type Access =
  | { readonly _tag: "Trial"; readonly endsAt: number }
  | { readonly _tag: "Subscribed" }
  /** No live subscription. `tried`: it had one, and with it its trial. */
  | { readonly _tag: "None"; readonly tried: boolean };

export const Access = {
  of: (plan: Option.Option<Plan>): Access => {
    if (Option.isNone(plan)) return { _tag: "None", tried: false };
    switch (plan.value.status) {
      case "trialing":
        return { _tag: "Trial", endsAt: Option.getOrElse(plan.value.trialEnd, () => 0) };
      // Stripe retries a failed payment while `past_due`: the queue goes on meanwhile.
      case "active":
      case "past_due":
        return { _tag: "Subscribed" };
      default:
        return { _tag: "None", tried: true };
    }
  },
};

/** Why a repo's waiting PRs are on hold: `reason` for the dashboard, `comment` for the PR. */
export interface Held {
  readonly reason: Hold.Hold;
  readonly comment: string;
}

/** The workspace's plan and counts, as D1 keeps them: the one truth the gate acts on. */
export class Plans extends Context.Service<
  Plans,
  {
    readonly subscription: (
      installationId: number,
    ) => Effect.Effect<Option.Option<Plan>, StoreError>;
    readonly addSeat: (
      installationId: number,
      login: string,
      at: number,
    ) => Effect.Effect<boolean, StoreError>;
    readonly countOnce: (
      installationId: number,
      kind: "pr" | "job",
      key: string,
      at: number,
    ) => Effect.Effect<boolean, StoreError>;
    readonly uncount: (
      installationId: number,
      kind: "pr" | "job",
      key: string,
    ) => Effect.Effect<boolean, StoreError>;
    readonly usedSince: (
      installationId: number,
      kind: "pr" | "job",
      since: number,
    ) => Effect.Effect<number, StoreError>;
  }
>()("@mergeloop/billing/Plans") {}

export type PlansShape = Context.Service.Shape<typeof Plans>;

/**
 * What the proxy's record says of a job of the installation's: whether the provider would not
 * run it. Read from the proxy's own record of the job's calls, as its requester wrote it to
 * history once the job's result was delivered, never from what the job says of itself: true only
 * when a provider refused a call and no model answered one, over every attempt written (the
 * refund rule, `Metered.unavailable`); false once a model answered, for a job that made no call,
 * and for a job with no record written, which may be one whose result is not yet delivered or
 * never was.
 */
export class ProviderVerdict extends Context.Service<
  ProviderVerdict,
  {
    readonly notRun: (installationId: number, jobKey: string) => Effect.Effect<boolean, StoreError>;
  }
>()("@mergeloop/billing/ProviderVerdict") {
  /** What a job with no record answers: it counts as one that ran. */
  static readonly unrecorded = Layer.succeed(
    ProviderVerdict,
    ProviderVerdict.of({ notRun: () => Effect.succeed(false) }),
  );

  /** From the history's record of each job's calls (`History.calls`). */
  static readonly recorded = Layer.effect(
    ProviderVerdict,
    Effect.gen(function* () {
      const history = yield* History;
      return ProviderVerdict.of({
        notRun: (installationId, jobKey) =>
          Effect.map(
            history.calls(installationId, jobKey),
            Option.match({ onNone: () => false, onSome: Metered.unavailable }),
          ),
      });
    }),
  );
}

/**
 * The plan could not be read, or a count could not be made or taken back: distinct from every
 * answer. `reason` says which, and why, for a person to read; `cause` is the store's failure. The
 * loop runs the step again; it never goes on as if answered.
 */
export class BillingUnavailable extends Data.TaggedError("BillingUnavailable")<{
  readonly reason: string;
  readonly cause: unknown;
}> {
  override get message(): string {
    return this.reason;
  }
}

/**
 * Keys are the workspace's, counted once each within it: a caller names its enqueue or job so no
 * other repo of the workspace can name the same one (with the repo, and MergeLoop's own numbers:
 * the unit's PR number and which enqueue of it this is, the job's id), never text a PR's author
 * chooses alone. A `jobKey` is also how the proxy's record is found, so it is the job's id across
 * the deployment.
 */
export interface QueueBillingShape {
  /** Why the waiting PRs of a repo of `account`'s workspace go on hold, if they do. */
  readonly gate: (
    installationId: number,
    account: string,
    isPrivate: boolean,
  ) => Effect.Effect<Option.Option<Held>, BillingUnavailable>;
  /**
   * A PR by `authors` joined a queue, as the enqueue `key` names it: on a public repo it counts
   * once; on a private one each author takes a seat, subscribed or not yet.
   */
  readonly queued: (
    installationId: number,
    isPrivate: boolean,
    authors: ReadonlyArray<string>,
    key: string,
  ) => Effect.Effect<void, BillingUnavailable>;
  /** The job `jobKey` started: on a public repo it counts, once. */
  readonly jobStarted: (
    installationId: number,
    isPrivate: boolean,
    jobKey: string,
  ) => Effect.Effect<void, BillingUnavailable>;
  /** The job `jobKey` ended: taken back only if the proxy's record says the provider would not run it. */
  readonly jobEnded: (
    installationId: number,
    isPrivate: boolean,
    jobKey: string,
  ) => Effect.Effect<void, BillingUnavailable>;
  /**
   * The run `jobKey` never started: its runner refused the start for now (at capacity, GitHub
   * unavailable), as its requester heard from the runner itself, never from the job. Its count is
   * taken back, unverified by the proxy, which has no record of a run that never began. It never
   * takes back more than was counted: a key never counted, or taken back already, changes nothing.
   */
  readonly jobRefused: (
    installationId: number,
    isPrivate: boolean,
    jobKey: string,
  ) => Effect.Effect<void, BillingUnavailable>;
}

/**
 * What a count is kept under: the SHA-256 of its key, in hex. The store takes visible ASCII of at
 * most 200 characters; a caller's key (an enqueue's parts, a job's id with its trunk's name) may be
 * longer or other text, and is the same count whatever it is.
 */
export const countKey = (key: string): Effect.Effect<string> =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))).pipe(
    Effect.map((d) =>
      Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join(""),
    ),
  );

/** A store's failure as `BillingUnavailable`: `what` could not be done, and the store's word why. */
const unavailable = (what: string) =>
  Effect.mapError(
    (cause: StoreError) => new BillingUnavailable({ reason: `${what}: ${cause.message}`, cause }),
  );

const unsubscribed = (url: string, tried: boolean): Held => {
  const what = tried
    ? `the MergeLoop subscription for private repos has ended. Subscribe again in the [dashboard](${url})`
    : `MergeLoop on private repos needs a subscription. Start a free trial of ${TRIAL_DAYS} days in the [dashboard](${url}), with no card`;
  return {
    reason: { kind: "no_subscription" },
    comment: `On hold: ${what}. Public repos stay free, and private ones cost $${PRICE_USD} a month per seat: a developer whose PRs MergeLoop queues. It keeps its place in the queue, and goes on once subscribed.`,
  };
};

const fairUse = (account: string): Held => ({
  reason: { kind: "fair_use_limit" },
  comment: `On hold: \`${account}\`'s public repos queued ${FAIR_USE_PRS} PRs, or ran ${FAIR_USE_JOBS} jobs, in the last hour: MergeLoop's fair-use limit. It keeps its place in the queue, and goes on once the last hour is under the limit.`,
});

export class QueueBilling extends Context.Service<QueueBilling, QueueBillingShape>()(
  "@mergeloop/billing/QueueBilling",
) {
  /** Self-hosted: everything passes, nothing is counted. */
  static readonly off = Layer.succeed(
    QueueBilling,
    QueueBilling.of({
      gate: () => Effect.succeedNone,
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobEnded: () => Effect.void,
      jobRefused: () => Effect.void,
    }),
  );

  /** Hosted: `publicUrl` is where users reach the dashboard. */
  static readonly layer = (config: { readonly publicUrl: string }) =>
    Layer.effect(
      QueueBilling,
      Effect.gen(function* () {
        const plans = yield* Plans;
        const verdict = yield* ProviderVerdict;
        const base = config.publicUrl.replace(/\/+$/, "");
        const settings = (account: string) => `${base}/${account}/settings`;

        const answer = (installationId: number, account: string, isPrivate: boolean) =>
          Effect.gen(function* () {
            if (!isPrivate) {
              const since = (yield* Clock.currentTimeMillis) - HOUR;
              const prs = yield* plans.usedSince(installationId, "pr", since);
              const jobs = yield* plans.usedSince(installationId, "job", since);
              return prs >= FAIR_USE_PRS || jobs >= FAIR_USE_JOBS
                ? Option.some(fairUse(account))
                : Option.none();
            }
            const access = Access.of(yield* plans.subscription(installationId));
            return access._tag === "None"
              ? Option.some(unsubscribed(settings(account), access.tried))
              : Option.none<Held>();
          });

        return QueueBilling.of({
          gate: (installationId, account, isPrivate) =>
            answer(installationId, account, isPrivate).pipe(
              unavailable("the workspace's plan could not be read"),
            ),
          queued: (installationId, isPrivate, authors, key) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              if (!isPrivate) {
                yield* plans.countOnce(installationId, "pr", yield* countKey(key), now);
                return;
              }
              for (const login of authors) {
                if (yield* plans.addSeat(installationId, login, now))
                  yield* Effect.logInfo("seat taken").pipe(
                    Effect.annotateLogs({ installation: installationId, login }),
                  );
              }
            }).pipe(unavailable("the PR's place in the plan could not be recorded")),
          // A start told again after its job was taken back (the provider would not run it) is
          // that job still: not counted again.
          jobStarted: (installationId, isPrivate, jobKey) =>
            isPrivate
              ? Effect.void
              : Effect.gen(function* () {
                  if (yield* verdict.notRun(installationId, jobKey)) return;
                  const now = yield* Clock.currentTimeMillis;
                  yield* plans.countOnce(installationId, "job", yield* countKey(jobKey), now);
                }).pipe(unavailable("the job's count could not be recorded")),
          jobEnded: (installationId, isPrivate, jobKey) =>
            isPrivate
              ? Effect.void
              : verdict.notRun(installationId, jobKey).pipe(
                  Effect.flatMap((notRun) =>
                    notRun
                      ? Effect.flatMap(countKey(jobKey), (k) =>
                          plans.uncount(installationId, "job", k),
                        )
                      : Effect.void,
                  ),
                  Effect.asVoid,
                  unavailable("the job's count could not be taken back"),
                ),
          jobRefused: (installationId, isPrivate, jobKey) =>
            isPrivate
              ? Effect.void
              : Effect.flatMap(countKey(jobKey), (k) =>
                  plans.uncount(installationId, "job", k),
                ).pipe(
                  Effect.asVoid,
                  unavailable("the refused run's count could not be taken back"),
                ),
        });
      }),
    );
}
