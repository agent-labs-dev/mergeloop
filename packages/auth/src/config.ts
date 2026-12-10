// What auth is told of the deployment: `WebConfig`'s part of `crates/web/src/lib.rs` that auth
// reads, and the setup token.
import type { User } from "@mergeloop/github";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

/** The hosted plan, as `/api/session` shows it: `PricingView` of `crates/web/src/billing.rs`. */
export interface PricingView {
  readonly priceUsd: number;
  readonly trialDays: number;
  readonly fairUsePrs: number;
  readonly fairUseJobs: number;
}

/** Product analytics in the browser: PostHog's project key and host. */
export interface AnalyticsView {
  readonly key: string;
  readonly host: string;
}

/** Who signed in, and the workspaces they reach: what product analytics hears of a sign-in. */
export interface SignedInEvent {
  readonly login: string;
  readonly avatarUrl: string;
  readonly installations: ReadonlyArray<User.UserInstallation>;
}

export class AuthConfig extends Context.Service<
  AuthConfig,
  {
    /** Where users reach the dashboard, as `https://mergeloop.ai`. GitHub redirects here. */
    readonly publicUrl: string;
    /** The hosted App, from the environment. `None` self-hosted, where the vault keeps it. */
    readonly hostedApp: Option.Option<User.AppCredentials>;
    /** `None` when analytics are off, as self-hosted. */
    readonly analytics: Option.Option<AnalyticsView>;
    /** The plan; `None` without billing, as self-hosted. */
    readonly pricing: Option.Option<PricingView>;
    /** Told of each sign-in: product analytics. Its failure fails nothing. */
    readonly signedIn: (event: SignedInEvent) => Effect.Effect<void>;
  }
>()("@mergeloop/auth/AuthConfig") {
  /** A config with nothing told of sign-ins. */
  static readonly make = (options: {
    readonly publicUrl: string;
    readonly hostedApp?: User.AppCredentials;
    readonly analytics?: AnalyticsView;
    readonly pricing?: PricingView;
    readonly signedIn?: (event: SignedInEvent) => Effect.Effect<void>;
  }): Layer.Layer<AuthConfig> =>
    Layer.succeed(
      AuthConfig,
      AuthConfig.of({
        publicUrl: options.publicUrl,
        hostedApp: Option.fromNullishOr(options.hostedApp),
        analytics: Option.fromNullishOr(options.analytics),
        pricing: Option.fromNullishOr(options.pricing),
        signedIn: options.signedIn ?? (() => Effect.void),
      }),
    );
}

/** Cookies carry `Secure` when the dashboard is served over https. */
export const secureCookies = (publicUrl: string): boolean => publicUrl.startsWith("https://");

/**
 * The setup token, which unlocks creating the self-hosted App before it exists. Each isolate
 * holds its own: whether the App exists, which the vault says, is what ends setup everywhere.
 */
export class SetupToken extends Context.Service<
  SetupToken,
  {
    readonly expected: Effect.Effect<Option.Option<Redacted.Redacted<string>>>;
    /** Forgets it: the App exists. */
    readonly clear: Effect.Effect<void>;
  }
>()("@mergeloop/auth/SetupToken") {
  /** The token of this process, until the App exists. `None` hosted. */
  static readonly layerMemory = (
    token: Option.Option<Redacted.Redacted<string>>,
  ): Layer.Layer<SetupToken> =>
    Layer.sync(SetupToken, () => {
      let held = token;
      return SetupToken.of({
        expected: Effect.sync(() => held),
        clear: Effect.sync(() => {
          held = Option.none();
        }),
      });
    });
}
