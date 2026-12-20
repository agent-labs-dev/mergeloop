// What the queue's loop asks of the world (`QueueEnv` of `@mergeloop/queue`), as a repository's
// object provides it. Each seam is real, an honest "off" where it gates nothing, or a refusal
// where the Rust checks something before it acts that this deployment cannot: never a pass.
//
// - GitHub: the App's client for the repository's installation (`appGitHub`), the App read from
//   the vault each time it is asked for (`readApp`): a failure to read it is said, never taken
//   for "no App", and never kept. The object runs no step without one.
// - The stores: the object's own SQLite (`QueueStore.ts`), the queue's tables with them.
// - Workspace: the workspace's repo defaults over the deployment's (`Settings.inherited`), the
//   Rust's `inherited`.
// - RepoStatus: the config file's error on the repo's row (`Workspaces.setConfigError`), which
//   the dashboard shows: the Rust's `set_config_error`; and what each read of the repo saw, its
//   visibility and the agent's tasks (`repoReadRecorded`): the Rust's `set_repo_read`.
// - ReviewGate: on as the Rust's `read_repo` decides it (the workspace's saved settings, the
//   repo's over them, on by default only with a key for the review's model), over the object's
//   own reviews (`@mergeloop/review`). Where the deployment runs no review (its switch,
//   `MERGELOOP_REVIEW`, off, or no runners: `Given.reviews`), where it is on, the unit leaves once,
//   told MergeLoop cannot yet review here (`NotPorted`, `review`). Where it is off, nothing holds a
//   PR, as the Rust's `review_hold` returns at once.
// - Billing: as the deployment's Stripe bindings say (`billingSetup`). All set: the plan's gate
//   (`@mergeloop/billing`) over the workspace's store, its counts kept there, a job taken back
//   when its record of calls in history says the provider would not run it, and counted as one
//   that ran while it has none (`ProviderVerdict.recorded`). None set: nothing is held or
//   counted, as a self-hosted Rust runs with `billing: None`. Some set, or unreadable: refused as set wrong, so
//   each unit leaves once (`NotPorted`, `billing`), told what to set; never a pass.
// - Prep: off, as the Rust with `MERGEPATROL_PREP=false`: the lane's own job rebases a PR and
//   waits for its checks before it merges, so nothing passes unchecked. No deployment here turns
//   it on.
// - Builders, Analytics: off. They gate nothing: the build lane's authors, the product's
//   analytics.
// - Sandbox: none yet. Every job's start is refused as not ported (`NotPorted`, `sandbox`): the
//   PR leaves once, told MergeLoop cannot run a job in this deployment yet.
// - QueueConfig: the Rust's, its `webhooks` as `webhooksOn` says.

import { forQueue, ProviderVerdict, plansFromWorkspace, QueueBilling } from "@mergeloop/billing";
import { type Provider, RepoConfig, type RepoName, ReviewSettings } from "@mergeloop/core";
import {
  Api,
  App,
  Client,
  GitData,
  GitHub,
  GitHubFailed,
  Reviewing,
  Tokens,
  User,
} from "@mergeloop/github";
import { InstanceDefaults, STRIPE_ENV, stripeConfig } from "@mergeloop/handlers";
import {
  Analytics,
  Billing,
  Builders,
  NotPorted,
  Prep,
  QueueConfig,
  RepoStatus,
  ReviewGate,
  ReviewUnavailable,
  Sandbox,
  Workspace,
} from "@mergeloop/queue";
import type { RunCounts } from "@mergeloop/requester";
import { reviewGate } from "@mergeloop/review";
import { StoreError } from "@mergeloop/store";
import { CHATGPT_LOGIN, GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import {
  type AgentTask,
  Billing as BillingStore,
  History,
  Settings,
  Workspaces,
} from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { failingGitHub } from "./GitHubMethods.ts";

/** The repository an object holds, as the door's messages named it. */
export interface Held {
  readonly repo: RepoName;
  readonly repoId: number;
  readonly installationId: number;
}

/**
 * Whether GitHub delivers webhooks here, as the Rust's `webhooks` reads it: a secret, and a URL
 * GitHub delivers to, https. A dev stack takes deliveries on http from its own test, so counts:
 * `dev` is `MERGELOOP_DEV_ROUTES`, a Worker variable bound when the stack is planned from
 * Alchemy's dev context, which no request can set.
 */
export const webhooksOn = (secret: boolean, publicUrl: string, dev: boolean): boolean =>
  secret && (publicUrl.startsWith("https://") || dev);

const decodeCredentials = Schema.decodeUnknownOption(Schema.fromJsonString(User.AppCredentials));

/** Why the queue cannot reach GitHub for its repo now: it does nothing, says so, tries again. */
export class GitHubUnavailable extends Data.TaggedError("GitHubUnavailable")<{
  /** Which of the alarm's failures it is (`Hosted.FAILURES`). */
  readonly failure: "no-app" | "app-unreadable" | "app-key";
  readonly reason: string;
}> {}

/** The instance's App as the vault holds it now, and whether it has a webhook secret. */
export interface AppNow {
  readonly creds: User.AppCredentials;
  readonly webhookSecret: boolean;
}

/** The App, read from the vault now. Never cached: a new App or a rotated key is read next time. */
export const readApp: Effect.Effect<AppNow, GitHubUnavailable, Vault> = Effect.gen(function* () {
  const vault = yield* Vault;
  const stored = yield* Effect.mapError(
    vault.get(Scope.instance, GITHUB_APP),
    (e) =>
      new GitHubUnavailable({
        failure: "app-unreadable",
        reason: `could not read the GitHub App: ${e.message}`,
      }),
  );
  if (Option.isNone(stored))
    return yield* new GitHubUnavailable({ failure: "no-app", reason: "no GitHub App yet" });
  const creds = decodeCredentials(Redacted.value(stored.value.value));
  if (Option.isNone(creds)) {
    return yield* new GitHubUnavailable({
      failure: "app-unreadable",
      reason: "the GitHub App's record does not decode",
    });
  }
  const webhookSecret = Option.exists(creds.value.webhookSecret, (w) => Redacted.value(w) !== "");
  return { creds: creds.value, webhookSecret };
});

/**
 * The App's clients for `installationId`, for as long as the scope lasts: GitHub's reads and
 * writes, its git data, the review's reads and writes, the App's bot's login, and a repository's
 * GraphQL node id, over the one set of the installation's tokens and the one App, so the App is
 * read once for all of them.
 */
export const appClients = (app: AppNow, installationId: number) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const context = yield* Layer.build(
      Layer.mergeAll(Client.layer, GitData.layer, Reviewing.layer).pipe(
        Layer.provideMerge(Api.layer),
        Layer.provide(Tokens.layerMemory(installationId)),
        Layer.provideMerge(App.layer({ appId: app.creds.id, privateKey: app.creds.pem })),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      ),
    ).pipe(
      Effect.catchCause(() =>
        Effect.fail(
          new GitHubUnavailable({
            failure: "app-key",
            reason: "the GitHub App's key does not import",
          }),
        ),
      ),
    );
    const api = Context.get(context, Api);
    return {
      github: Context.get(context, GitHub),
      gitData: Context.get(context, GitData),
      reviewing: Context.get(context, Reviewing),
      botLogin: Context.get(context, App).botLogin,
      nodeIdOf: (repoId: number) => nodeIdOf(api, repoId),
    };
  });

/**
 * Repository `repoId`'s GraphQL node id, as GitHub's REST record of it says: one request, by the
 * repository's id, which a rename or a transfer keeps, and the record's own id checked against it.
 */
export const nodeIdOf = (api: Api["Service"], repoId: number) =>
  Effect.flatMap(api.rest("GET", `/repositories/${repoId}`), (json) => {
    const record = json as { id?: unknown; node_id?: unknown } | null;
    const id = record?.node_id;
    return record?.id === repoId && typeof id === "string" && id !== ""
      ? Effect.succeed(id)
      : Effect.fail(new GitHubFailed({ reason: "the repository's node id" }));
  });

/**
 * `read` of repository `repoId`'s node id, remembered in `known` once it succeeds: a node id never
 * changes, so it is read once while `known` lasts. A failed read is not remembered.
 */
export const nodeIdKept = <E>(
  known: Map<number, string>,
  repoId: number,
  read: Effect.Effect<string, E>,
): Effect.Effect<string, E> =>
  Effect.suspend(() => {
    const had = known.get(repoId);
    return had !== undefined
      ? Effect.succeed(had)
      : Effect.tap(read, (id) => Effect.sync(() => void known.set(repoId, id)));
  });

/** The App's client for `installationId`, for as long as the scope lasts. */
export const appGitHub = (app: AppNow, installationId: number) =>
  Effect.map(appClients(app, installationId), (c) => c.github);

/**
 * How this deployment bills, as Stripe's bindings say: not at all (none set), with the plan's gate
 * (all set), or set wrong (some set, or ones it cannot read), which bills nothing and passes
 * nothing.
 */
export type BillingSetup = "off" | "on" | "set wrong";
export const billingSetup: Effect.Effect<BillingSetup> = stripeConfig.pipe(
  Effect.map((c): BillingSetup => (Option.isSome(c) ? "on" : "off")),
  Effect.orElseSucceed((): BillingSetup => "set wrong"),
);

/** The sandbox of a deployment with none: every job's start refused, as not ported. */
export const noSandbox = Layer.succeed(
  Sandbox,
  Sandbox.of({
    start: () =>
      Effect.fail(new NotPorted({ feature: "sandbox", where: "this deployment has no sandbox" })),
    // No job ever starts: none to stop, nothing asked to settle.
    cancel: () => Effect.void,
    ending: () => Effect.void,
  }),
);

/** What the object gives the queue's world besides the workspace's stores. */
export interface Given {
  readonly github: GitHub["Service"];
  /** Whether GitHub delivers webhooks here: `webhooksOn`. */
  readonly webhooks: boolean;
  /** How the deployment bills: `billingSetup`. */
  readonly billing: BillingSetup;
  /** Where users reach the dashboard: the plan's hold comments link to it. */
  readonly publicUrl: string;
  /** A dev stack's test's sandbox; by default none (`noSandbox`). */
  readonly sandbox?: Sandbox["Service"];
  /**
   * The job runners' sandbox (`SandboxPort.ts`), where the deployment's switch lets it: built over
   * the repo's own billing, which counts each run it asks. It runs the queue's jobs; the review
   * runs on the runners only where the deployment runs reviews (`reviews`).
   */
  readonly port?: (runs: RunCounts) => Sandbox["Service"];
  /**
   * Whether this deployment runs the agent's review (`MERGELOOP_REVIEW`, with the runners): the
   * gate starts reviews, which the alarm's review wake runs. Off, the gate refuses as not ported.
   */
  readonly reviews?: boolean;
}

/**
 * The review settings the Rust's `read_repo` makes: the workspace's saved ones with the repo's
 * over them; on by default, but where the workspace never chose and the repo does not say, only
 * with the workspace's key for the review's model.
 */
const reviewSettings = (installationId: number, repo: RepoConfig.RepoSettings) =>
  Effect.gen(function* () {
    const saved = yield* (yield* Settings).get(installationId, "review");
    const review = ReviewSettings.withOverrides(
      Option.getOrElse(saved, () => ReviewSettings.DEFAULT_SETTINGS),
      repo.review,
    );
    if (!review.enabled || Option.isSome(saved) || Option.isSome(repo.review.enabled)) {
      return review;
    }
    const [provider] = RepoConfig.agentModel(repo.agent, "review");
    const keyed = yield* Effect.mapError(
      (yield* Vault).hasModelKey(Scope.installation(installationId), provider),
      (cause) => new StoreError({ message: "could not read the workspace's model key", cause }),
    );
    return { ...review, enabled: keyed };
  });

/**
 * The agent's tasks a repo with `settings` runs, and on whose models, as the Rust's `read_repo`
 * records them: the rebase always, the CI fix where it may try, the review where it is on.
 */
export const agentTasks = (
  settings: RepoConfig.RepoSettings,
  reviewOn: boolean,
): ReadonlyArray<AgentTask> =>
  (
    [
      ["rebase", true],
      ["fix", RepoConfig.fixCiAllowed(settings.fix_ci) > 0],
      ["review", reviewOn],
    ] as const
  )
    .filter(([, runs]) => runs)
    .map(([task]) => ({ task, provider: RepoConfig.agentModel(settings.agent, task)[0] }));

/**
 * What a read of `held` saw, recorded on its workspace's row as the Rust's `set_repo_read`: its
 * visibility, and the agent's tasks its settings run with the review as the gate decides it. The
 * row is written only where either differs (`Workspaces.setRepoRead`).
 */
export const repoReadRecorded = (held: Held, isPrivate: boolean, repo: RepoConfig.RepoSettings) =>
  Effect.gen(function* () {
    const review = yield* reviewSettings(held.installationId, repo);
    yield* (yield* Workspaces).setRepoRead(
      held.installationId,
      held.repoId,
      isPrivate,
      agentTasks(repo, review.enabled),
    );
  });

/**
 * The queue's adapter's `onPlan` for `installationId` (`@mergeloop/requester`'s `Deps`): whether
 * the workspace's credential for `provider`'s models is its ChatGPT login, which a job prefers to
 * an API key (`Vault.hasModelKey`). Only OpenAI's models run on one; for the rest the vault is not
 * asked. The adapter is wired here with the queue's other reads.
 */
export const onPlanOf =
  (vault: Context.Service.Shape<typeof Vault>, installationId: number) =>
  (provider: Provider.Provider) =>
    provider === "openai"
      ? Effect.map(vault.status(Scope.installation(installationId), CHATGPT_LOGIN), Option.isSome)
      : Effect.succeed(false);

/**
 * The queue's adapter's `runs` (`@mergeloop/requester`'s `RunCounts`): each run it asks of the
 * runner counted, and taken back, by the billing service the queue's `Billing` is made from
 * (`forQueue`): a run the provider would not run, as the proxy's record shows; a run the runner
 * refused to start, on the runner's answer. The queue decides who may run; the adapter only
 * reports runs.
 */
export const runCountsOf = <
  B extends {
    readonly jobStarted: (isPrivate: boolean, run: string) => Effect.Effect<void, unknown>;
    readonly jobEnded: (isPrivate: boolean, run: string) => Effect.Effect<void, unknown>;
    readonly jobRefused: (isPrivate: boolean, run: string) => Effect.Effect<void, unknown>;
  },
>({
  jobStarted,
  jobEnded,
  jobRefused,
}: B): {
  readonly counted: (run: string, isPrivate: boolean) => Effect.Effect<void, unknown>;
  readonly takenBack: (
    run: string,
    isPrivate: boolean,
    why: "not run" | "refused" | "not held",
  ) => Effect.Effect<void, unknown>;
} => ({
  counted: (run, isPrivate) => jobStarted(isPrivate, run),
  takenBack: (run, isPrivate, why) =>
    // Refused, or never held: nothing ran, so the count goes. Not run: as the proxy's record says.
    why === "not run" ? jobEnded(isPrivate, run) : jobRefused(isPrivate, run),
});

/** A store's failure as a reason, with what caused it, for the step's log. */
const withCause = (e: StoreError): string =>
  e.cause === undefined ? e.message : `${e.message}: ${String(e.cause)}`;

/** Why a read's record is not tried: one before it in the same alarm hung. */
export const RECORD_HUNG =
  "an earlier record of what a read saw hung in this alarm: not tried again until the next";

/**
 * The queue's world for `held`, but its stores, which the object gives from its own SQLite. The
 * object builds it once an alarm.
 */
export const queueEnv = (held: Held, given: Given) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const context = yield* Effect.context<Settings | Vault | BillingStore | Workspaces>();
      // A read's record cut off as it hung (`Loop.RECORD_READ_WITHIN`) is the alarm's last: the
      // reads after it fail at once, so a hung store costs the alarm that bound once, not a read.
      const hung = yield* Ref.make(false);
      const review = yield* reviewGate({
        repo: held.repo,
        sandbox: given.sandbox !== undefined || given.reviews === true,
        settingsOf: (repo) =>
          reviewSettings(held.installationId, repo).pipe(
            Effect.mapError((e) => new ReviewUnavailable({ reason: withCause(e) })),
            Effect.provide(context),
          ),
        now: Clock.currentTimeMillis,
      });
      const billed = yield* billing(held, given);
      const settings = yield* Settings;
      const workspaces = yield* Workspaces;
      const instance = yield* InstanceDefaults;
      return Layer.mergeAll(
        Layer.succeed(GitHub, given.github),
        Layer.succeed(
          Workspace,
          Workspace.of({ inherited: settings.inherited(held.installationId, instance) }),
        ),
        Layer.succeed(
          RepoStatus,
          RepoStatus.of({
            setConfigError: (error) =>
              workspaces.setConfigError(held.installationId, held.repoId, error),
            setRepoRead: (isPrivate, repo) =>
              Effect.flatMap(Ref.get(hung), (cut) =>
                cut
                  ? Effect.fail(new StoreError({ message: RECORD_HUNG }))
                  : repoReadRecorded(held, isPrivate, repo).pipe(
                      Effect.provide(context),
                      Effect.onInterrupt(() => Ref.set(hung, true)),
                    ),
              ),
          }),
        ),
        Layer.succeed(ReviewGate, review),
        billed,
        Analytics.off,
        Prep.off,
        Builders.off,
        sandboxOf(given, billed),
        QueueConfig.layer({ webhooks: given.webhooks }),
      );
    }),
  );

/**
 * The repo's `Sandbox`: a dev stack's test's, the runners' over the repo's billing where the switch
 * lets them, or none.
 */
const sandboxOf = (given: Given, billed: Layer.Layer<Billing>) => {
  const port = given.port;
  if (port !== undefined)
    return Layer.effect(
      Sandbox,
      Effect.gen(function* () {
        return port(runCountsOf(yield* Billing));
      }),
    ).pipe(Layer.provide(billed));
  return given.sandbox === undefined ? noSandbox : Layer.succeed(Sandbox, given.sandbox);
};

/** The repo's `Billing`, as `given.billing` says (`billingSetup`). */
export const billing = (held: Held, given: Pick<Given, "billing" | "publicUrl">) =>
  Effect.gen(function* () {
    if (given.billing === "off") return Billing.off;
    if (given.billing === "set wrong")
      return Layer.succeed(
        Billing,
        Billing.of({
          gate: () =>
            Effect.fail(
              new NotPorted({
                feature: "billing",
                where: `Stripe's bindings are set wrong: set all of ${STRIPE_ENV.join(", ")}, or none`,
              }),
            ),
          queued: () => Effect.void,
          jobStarted: () => Effect.void,
          jobRefused: () => Effect.void,
          jobEnded: () => Effect.void,
        }),
      );
    const store = yield* BillingStore;
    const history = yield* History;
    const gate = yield* Effect.provide(
      QueueBilling,
      QueueBilling.layer({ publicUrl: given.publicUrl }).pipe(
        Layer.provide(plansFromWorkspace.pipe(Layer.provide(Layer.succeed(BillingStore, store)))),
        // A job's refund from its record in history, once its requester has written it.
        Layer.provide(
          ProviderVerdict.recorded.pipe(Layer.provide(Layer.succeed(History, history))),
        ),
      ),
    );
    return Layer.succeed(
      Billing,
      Billing.of(forQueue(gate, { installationId: held.installationId, account: held.repo.owner })),
    );
  });

/**
 * The world of the queue a delivery hands its facts to (`Hosted.handOver`): those calls write the
 * object's store and nothing else. Every seam that could act refuses, so a step run on it, which
 * none is, could never pass a gate or reach GitHub.
 */
export const doorEnv = Layer.mergeAll(
  Layer.succeed(GitHub, failingGitHub(0, "the door makes no call to GitHub")),
  Layer.succeed(
    Workspace,
    Workspace.of({
      inherited: Effect.fail(new StoreError({ message: "the door reads no settings" })),
    }),
  ),
  Layer.succeed(
    ReviewGate,
    ReviewGate.of({
      hold: () => Effect.fail(new NotPorted({ feature: "review", where: "the door" })),
    }),
  ),
  Layer.succeed(
    Billing,
    Billing.of({
      gate: () => Effect.fail(new NotPorted({ feature: "billing", where: "the door" })),
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    }),
  ),
  RepoStatus.off,
  Analytics.off,
  Prep.off,
  Builders.off,
  noSandbox,
  QueueConfig.layer(),
);
