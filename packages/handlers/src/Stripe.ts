// Stripe, as hosted billing calls it: a checkout page and the customer portal (`checkout` and
// `portal` of `crates/billing/src/stripe.rs`), a subscription as Stripe has it now, and the
// signature on its webhooks. Billing is on only where the deployment sets Stripe's three
// bindings (`stripe()` of `crates/mergepatrol/src/config.rs`): `Stripe.layerConfig`. Off, the
// Rust's `billing: None`, self-hosted: `Stripe.off`. On, no call reaches Stripe yet:
// `Stripe.notPorted`, under which the billing routes answer 501 where the Rust would call
// Stripe, after the checks before it and before any write. Tests bind a fake.
import { NotImplemented } from "@mergeloop/api/errors";
import type { Subscription } from "@mergeloop/workspace";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

/** Stripe could not be asked, or refused: the route's 502, with what it said. */
export class StripeFailed extends Data.TaggedError("StripeFailed")<{
  /** As the Rust's `{e:#}` says it. Never holds the secret key. */
  readonly message: string;
}> {}

/** What a checkout subscribes: the workspace, for its seats, with a trial unless it had one. */
export interface CheckoutRequest {
  readonly installationId: number;
  /** The workspace's GitHub account, which names its settings page, where Stripe sends back. */
  readonly account: string;
  /** The Stripe customer it had, if any. */
  readonly customer: Option.Option<string>;
  readonly seats: number;
  readonly trialDays: Option.Option<number>;
}

export interface StripeApi {
  /** Whether `signature` (`Stripe-Signature`) signs `body`, at `nowSecs`, with the webhook secret. */
  readonly verify: (
    signature: string,
    body: Uint8Array,
    nowSecs: number,
  ) => Effect.Effect<boolean, NotImplemented>;
  /** A checkout page's URL. */
  readonly checkout: (
    request: CheckoutRequest,
  ) => Effect.Effect<string, StripeFailed | NotImplemented>;
  /** The customer portal's URL, for the workspace of `account`. */
  readonly portal: (
    installationId: number,
    account: string,
    customer: string,
  ) => Effect.Effect<string, StripeFailed | NotImplemented>;
  /** The subscription as Stripe has it now, and the installation it names, if it names one. */
  readonly subscription: (
    id: string,
  ) => Effect.Effect<
    { readonly subscription: Subscription; readonly installationId: Option.Option<number> },
    StripeFailed | NotImplemented
  >;
}

/** Stripe's bindings: its secret key, its webhooks' secret, the seat's price. */
export const STRIPE_ENV = [
  "MERGELOOP_STRIPE_SECRET_KEY",
  "MERGELOOP_STRIPE_WEBHOOK_SECRET",
  "MERGELOOP_STRIPE_PRICE",
] as const;

export interface StripeConfig {
  readonly secretKey: Redacted.Redacted<string>;
  readonly webhookSecret: Redacted.Redacted<string>;
  readonly price: string;
}

/** `stripe()`: the three, or none; some but not all stops the deployment. */
export const stripeConfig: Effect.Effect<
  Option.Option<StripeConfig>,
  Config.ConfigError
> = Effect.gen(function* () {
  const key = yield* Config.option(Config.Redacted(STRIPE_ENV[0]));
  const hook = yield* Config.option(Config.Redacted(STRIPE_ENV[1]));
  const price = yield* Config.option(Config.String(STRIPE_ENV[2]));
  if (Option.isNone(key) && Option.isNone(hook) && Option.isNone(price)) return Option.none();
  if (Option.isNone(key) || Option.isNone(hook) || Option.isNone(price)) {
    return yield* Effect.fail(
      new Config.ConfigError(
        new ConfigProvider.SourceError({
          message: `set all of ${STRIPE_ENV.join(", ")} for billing, or none`,
        }),
      ),
    );
  }
  return Option.some({ secretKey: key.value, webhookSecret: hook.value, price: price.value });
});

const notYet = Effect.fail(new NotImplemented({ message: "Not implemented yet: calling Stripe" }));

/** Hosted billing's Stripe; `None` where billing is off. */
export class Stripe extends Context.Service<Stripe, Option.Option<StripeApi>>()(
  "@mergeloop/handlers/Stripe",
) {
  /** Billing is on, and no call reaches Stripe yet: each is the route's 501. */
  static readonly notPorted: Layer.Layer<Stripe> = Layer.succeed(
    Stripe,
    Option.some({
      verify: () => notYet,
      checkout: () => notYet,
      portal: () => notYet,
      subscription: () => notYet,
    }),
  );

  /** No billing: self-hosted. */
  static readonly off: Layer.Layer<Stripe> = Layer.succeed(Stripe, Option.none());

  /** On where Stripe's bindings are set, as `notPorted`; else off. */
  static readonly layerConfig: Layer.Layer<Stripe, Config.ConfigError> = Layer.unwrap(
    Effect.map(stripeConfig, (c) => (Option.isSome(c) ? Stripe.notPorted : Stripe.off)),
  );
}
