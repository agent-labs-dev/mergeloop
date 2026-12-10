// What auth is told of the deployment: `WebConfig`'s part of `crates/web/src/lib.rs` that auth
// reads, and the setup token.

import { Str } from "@mergeloop/core";
import type { User } from "@mergeloop/github";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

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
        // As the Rust trims it: `https://host/` would make `https://host//auth/callback`.
        publicUrl: options.publicUrl.replace(/\/+$/, ""),
        hostedApp: Option.fromNullishOr(options.hostedApp),
        analytics: Option.fromNullishOr(options.analytics),
        pricing: Option.fromNullishOr(options.pricing),
        signedIn: options.signedIn ?? (() => Effect.void),
      }),
    );
}

/** Cookies carry `Secure` when the dashboard is served over https. */
export const secureCookies = (publicUrl: string): boolean => publicUrl.startsWith("https://");

/** Where the deploy puts the setup token: a secret it generates and shows the owner once. */
export const SETUP_TOKEN_ENV = "MERGELOOP_SETUP_TOKEN";

/**
 * The setup token, which unlocks creating the self-hosted App before it exists. A deploy-time
 * secret, so every isolate holds the same one. Setup is closed for good once the App exists in
 * the vault, whatever the token: `None` here only means setup was never turned on.
 */
export class SetupToken extends Context.Service<
  SetupToken,
  {
    /** The token, trimmed; `None` when unset or blank: setup is off. */
    readonly expected: Option.Option<Redacted.Redacted<string>>;
  }
>()("@mergeloop/auth/SetupToken") {
  /** `MERGELOOP_SETUP_TOKEN` through Effect's `Config`. Unset or blank is off, never generated. */
  static readonly layerConfig: Layer.Layer<SetupToken, Config.ConfigError> = Layer.effect(
    SetupToken,
    Effect.gen(function* () {
      const raw = yield* Config.option(Config.Redacted(SETUP_TOKEN_ENV));
      const trimmed = Option.map(raw, (t) => Str.trim(Redacted.value(t)));
      return SetupToken.of({
        expected: Option.map(
          Option.filter(trimmed, (t) => t !== ""),
          (t) => Redacted.make(t, { label: "setup-token" }),
        ),
      });
    }),
  );

  /** A token given as it is. For tests only: a Worker's isolates each read `layerConfig`. */
  static readonly layerMemory = (
    token: Option.Option<Redacted.Redacted<string>>,
  ): Layer.Layer<SetupToken> => Layer.succeed(SetupToken, SetupToken.of({ expected: token }));
}
