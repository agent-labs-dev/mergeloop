// What the Worker's handlers run over, binding by binding: the workspace stores on D1, the vault
// over them with the deploy's master keys, `Auth` with the setup token and GitHub through `fetch`,
// the deployment's repo defaults, the model providers through `fetch`, GitHub as the App's
// installations for the repo routes, and the queue's wake (not ported: the PRs a route labels wait
// for their webhooks).
import type { D1Client } from "@effect/sql-d1/D1Client";
import * as D1 from "@effect/sql-d1/D1Client";
import { Auth, AuthConfig, Seen, SetupToken } from "@mergeloop/auth";
import { InstallationTokens } from "@mergeloop/github";
import {
  FAIR_USE_JOBS,
  FAIR_USE_PRS,
  GitHubAccess,
  gateLive,
  InstanceDefaults,
  type Limiter,
  ModelProviders,
  Owners,
  PRICE_USD,
  PullStatus,
  QueueWake,
  Stripe,
  TRIAL_DAYS,
} from "@mergeloop/handlers";
import { SECRET_KEY_ENV, Vault } from "@mergeloop/vault";
import { Batch, primaryServices } from "@mergeloop/workspace";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { Workspaces } from "./Workspaces.ts";

/**
 * The workspace stores on the D1 client the Worker opened: every one on the primary, as
 * `@mergeloop/workspace` requires of what authorises a request or holds a secret. `Batch` is the
 * client's `db.batch`.
 */
export const storesOn = (client: D1Client & SqlClient.SqlClient) =>
  Layer.mergeAll(primaryServices, Workspaces.layer).pipe(
    Layer.provideMerge(Batch.d1),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(D1.D1Client, client),
        Layer.succeed(SqlClient.SqlClient, client),
      ),
    ),
  );

/** `PricingView::new`, as the session carries it: the billing handlers' own numbers. */
const PLAN = {
  priceUsd: PRICE_USD,
  trialDays: TRIAL_DAYS,
  fairUsePrs: FAIR_USE_PRS,
  fairUseJobs: FAIR_USE_JOBS,
};

export interface HandlerOptions {
  /** Where users reach MergeLoop: GitHub's redirects, the cookies' `Secure`, MCP's metadata. */
  readonly publicUrl: string;
  /** `MERGELOOP_SECRET_KEY`: the vault's master keys. */
  readonly secretKey: Redacted.Redacted<string>;
  /**
   * The limiter (`@mergeloop/auth`'s `Limiter`): the Worker's rate-limit bindings. Required, so
   * no deployment counts in one isolate's memory by default.
   */
  readonly limiter: Layer.Layer<Limiter>;
  /** How GitHub and the rest are reached: the Worker's `fetch`, or a test's fake. */
  readonly http?: Layer.Layer<HttpClient.HttpClient>;
}

/**
 * `Auth` and what the handlers need besides the stores. The setup token and the repo defaults
 * are read from the Worker's bindings (`Config`); `Seen`, what GitHub said lately, is the
 * isolate's own.
 */
export const handlerServices = (options: HandlerOptions) =>
  Layer.mergeAll(
    Auth.layer,
    InstanceDefaults.layerConfig,
    ModelProviders.layer,
    // Who may change a workspace: GitHub, asked at each write, through the App's access.
    Owners.layer.pipe(Layer.provideMerge(GitHubAccess.layer)),
    QueueWake.notPorted,
    // Billing is on where Stripe's bindings are set, Stripe called over `fetch`; else off.
    Stripe.layerConfig,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Seen.layerMemory,
        // One limiter for the caller's checks and the routes alike.
        options.limiter,
        // The isolate's installation tokens: minted once an hour each, not once a request.
        InstallationTokens.memory(),
        SetupToken.layerConfig,
        // The session names the plan exactly where billing is on, as the Rust's.
        Layer.unwrap(
          Effect.gen(function* () {
            const billing = yield* Stripe;
            return Option.isSome(billing)
              ? AuthConfig.make({ publicUrl: options.publicUrl, pricing: PLAN })
              : AuthConfig.make({ publicUrl: options.publicUrl });
          }),
        ).pipe(Layer.provide(Stripe.layerConfig)),
        options.http ?? FetchHttpClient.layer,
        // A key that does not parse stops the Worker, as an unset one does. The vault's
        // messages describe the key's shape, never its bytes.
        Layer.catchCause(Vault.layerFromKeys(options.secretKey), (cause) =>
          Layer.effect(
            Vault,
            Effect.fail(
              new Config.ConfigError(
                new ConfigProvider.SourceError({
                  message: `${SECRET_KEY_ENV}: ${(Cause.squash(cause) as { message?: string }).message ?? "does not parse"}`,
                }),
              ),
            ),
          ),
        ),
      ),
    ),
  );

/**
 * The read of a PR's status (`PullStatus`), over `handlerServices`, the stores and the repos'
 * objects (`QueueLanes`), with billing's gate where Stripe's bindings are set.
 */
export const pullStatusOver = (publicUrl: string) =>
  PullStatus.layer({ publicUrl }).pipe(Layer.provide(gateLive({ publicUrl })));
