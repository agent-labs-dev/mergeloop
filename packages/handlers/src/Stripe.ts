// Stripe, as hosted billing calls it: `crates/billing/src/stripe.rs` on a Worker. Billing is on
// only where the deployment sets Stripe's three bindings (`stripe()` of
// `crates/mergepatrol/src/config.rs`): `Stripe.layerConfig` binds `Stripe.layer` over the
// Worker's `fetch`. Off, the Rust's `billing: None`, self-hosted: `Stripe.off`, and nothing here
// runs. Tests bind the same layer over a fake Stripe (`test/fakeStripe.ts`).
//
// One rule over all of it: what Stripe can say when asked is asked of it at the moment of the
// decision, never kept. Whether a customer has a subscription that bills, which sessions are
// open, which of two subscriptions is the workspace's: each is read from Stripe where it decides
// something. v1's top-level lists are immediately consistent (`docs.stripe.com/api/v2/overview`);
// Search is not, and is not used. `StripeLedger` keeps only what Stripe cannot be asked for then:
// a workspace's customer and the seat sync's hold. Nothing is forgotten on an answer that does
// not prove nothing happened: nothing of a request's is kept to forget.
//
// What holds, each shown by a test (`test/stripe.test.ts` unless named):
//
// 1. At most one open checkout session a workspace, and none while its customer has a
//    subscription Stripe may bill (`billing.ts`, `openSession`). Every checkout is for the
//    workspace's one customer; its subscriptions are read first, every page (a late webhook
//    changes nothing); its open sessions are read, by status, all of them; one of this very form
//    is handed back, every other expired; a new one is made under a key of the customer's newest
//    session of any status and of the keys Stripe has spent. Two requests for the same checkout
//    never hold different keys unless Stripe said the first is spent: a key moves on only when
//    Stripe replays a 500 it kept under it (`Idempotent-Replayed: true`,
//    `docs.stripe.com/error-low-level`), which every request sending that key hears alike, and
//    only after the open sessions are read again; a 502, 503 or 504, a 409 or a lost reply keeps
//    the key. Its subscriptions are read again after, and the store too, and the session expired
//    if one bills or gives access by then. `stripeAttacks.test.ts`, `stripeRecheck.test.ts`
//    (`recheck_02`, `recheck_05`), and "cut before or after Stripe takes any of its calls".
// 2. A workspace that may subscribe can: an ended subscription, an expired session, a key Stripe
//    forgot, a completed session whose subscription ended: the next checkout reads Stripe and
//    makes a session that works (`attack_02`; "a session Stripe expired after its day").
// 3. The stored subscription is the workspace's own at Stripe (`billing.ts`, `rank`, `newer`):
//    one that gives access (`trialing`, `active`, `past_due`) over one Stripe may only bill
//    (`incomplete`, `unpaid`, `paused`) over one ended; within a rank, the one Stripe made later.
//    The webhook asks Stripe for the stored one too, and writes only in place of the one it read;
//    the seat sync writes only the subscription it read. The Rust saves whichever event came
//    last (`attack_04`; `recheck_06` "an earlier active one kept").
// 4. Two subscriptions that bill one workspace are an error in the log, naming the installation
//    and both ids, each time the webhook or the checkout sees them, never acted on: an operator
//    refunds one and cancels it. The seat sync reads one subscription by its id and never sees a
//    second (`recheck_06` "two that bill").
// 5. A customer refused a checkout reaches the portal: it opens for the workspace's customer,
//    stored with a subscription or recorded, before any webhook (`recheck_06`).
// 6. One seat sync at a time, in fact: its budget starts before it takes the hold and ends before
//    the hold does; a seat change is sent only after the store says the hold is still its own,
//    by the clock now, for what the budget has left; each store write carries the hold; the
//    release is bounded (`attack_05`; "holds the sync through every call"; R39, R43).
// 7. No workspace's seats go unsynced for another's: a run passes only workspaces it asked Stripe
//    about, and stops when its budget is spent; one's failure is logged and the rest go on. A
//    run's budget is whole when it starts, so it asks about one at least: every workspace due is
//    reached within `due` runs whatever Stripe does, and within ⌈due / `SYNC_PAGE`⌉ + 1 while
//    Stripe answers within the budget. A run that leaves workspaces due logs how many
//    (`recheck_03`: 25 due, two hanging, all reached in four runs).
// 8. A subscription is MergeLoop's only if its metadata names an installation (`str::parse::<u64>`,
//    the Rust's rule) and its item's price is of MergeLoop's product: the configured price's
//    product, asked of Stripe once an isolate (a price's product never changes:
//    `docs.stripe.com/api/prices/update`). A price changed within the product keeps its
//    subscribers (`recheck_04`). Another product's on the shared account, with the same key or
//    none, is acknowledged and changes nothing. The Rust looks at the metadata alone.
// 9. The webhook's signature is the Rust's `verify` on every header it was asked
//    (`stripeRust.test.ts`), each candidate checked by `crypto.subtle.verify`; the body parsed
//    only after; no network. A header sent twice is joined with `, ` here, where the Rust reads
//    the first alone: a `t` in the second refuses here what the Rust takes, and a time only in the
//    second passes here what the Rust refuses, each only with a valid signature, recent, over the
//    body's bytes. A redirect is Stripe failing to answer, never followed.
//
// And as before: the requests are the Rust's (`stripeRust.test.ts`, 179 cases against the Rust's
// own client); the secrets never leave; Stripe down is not Stripe saying no; one budget a
// request (`StripeHttp.withBudget`, each route's worst case in `billing.ts`); off stays off, an
// empty binding unset.
//
// For an operator: to change the seat's price, make the new price under the same product and set
// `MERGELOOP_STRIPE_PRICE` to it; subscriptions on the old price stay MergeLoop's and are billed
// as they are. A price under another product makes every subscription on the old one no
// workspace's: move them to the new product in Stripe first. The product is learned again when
// an isolate starts.
//
// Where it differs from the Rust, on purpose:
//
// - Round 1: an `Idempotency-Key` on each POST; retries of what Stripe did not refuse; seats set
//   from Stripe's quantity read first; the webhook's read after its write; a redirect not
//   followed; a subscription id escaped in its path; a transport failure's words; an answer that
//   is no JSON in fewer words; a `trial_end` below zero or past what milliseconds hold read as
//   none; an `installation_id` past 2^53 - 1 no installation of this store's; an empty binding
//   unset.
// - Round 2: every checkout is for a customer made for the workspace (`POST /v1/customers`) or
//   the stored one; the Rust leaves the customer to Checkout. A session carries the digest of its
//   form in `metadata[mergeloop_form]`. A checkout reads the customer's subscriptions and sessions
//   first, and after; a trial only where neither the store nor Stripe has one; refused (`already
//   subscribed`) where Stripe has one that may bill, `unpaid`, `paused` and `incomplete` too. A
//   subscription for another product is no workspace's. The seat sync counts seats at each
//   workspace's turn, goes on past one that fails, and starts after the last run's place.
// - Round 3: the webhook keeps the subscription that gives access over a later one that does not,
//   and the later of two of a rank (the Rust saves whichever event came last); two that bill are
//   logged; the portal opens for a recorded customer before any subscription is stored (the
//   Rust's needs a stored one); MergeLoop's product, not its price, decides what is its.
// - Nothing Stripe says reaches a caller: a checkout or the portal Stripe fails is 502 with a
//   sentence of MergeLoop's (`upstream.ts`), Stripe's words, the secrets struck out, in the log.
//   The Rust's `stripe_error` answers with them (`stripe.test.ts`, "differs from the Rust").
//
// What the fake assumes that Stripe's documentation does not say: a session's URL is fixed at
// creation and `null` once it is not open; expiring a session that is not open is 400; two
// objects made in the same second list in the order they were made; `Stripe-Should-Retry` comes
// only with an in-flight 409, or where a test sets it.
//
// Known gaps, left on purpose:
//
// - A seat freed after the sync counted it and before Stripe took the change is still billed for
//   the period, and not refunded (the Rust's too): the window is the hold's check and the change.
// - A request racing another that expires its session can be handed that session's URL, dead,
//   with a 200; a second tab with another seat count expires the session someone is paying in.
//   Neither charges twice.
// - A checkout that meets another's create of the same key still running (409) waits out its
//   retries under that key, and may answer 502 before the other is done; never a second.
// - A 500 Stripe keeps under a key replays to every request sending it, so each moves to the next
//   key alike, `CREATE_ROUNDS` at most a checkout; a checkout whose every key so far is spent
//   answers 502 until Stripe forgets them (a day at least). Stripe may yet make the object of a
//   500 it kept, in its own reconciliation: a session so made is open beside the next one until
//   the next checkout expires it; a customer so made has no session.
// - Two sessions made in the same second may list in either order: a checkout that reads the one
//   that is not the newest sends a key already used, and Stripe refuses it (`idempotency_error`):
//   502, never a second.
// - `incomplete` cannot be paid in Stripe's customer portal: such a customer waits until Stripe
//   expires it, up to 23 hours. `paused` and `unpaid` are recovered in the portal only as it is
//   configured. This code assumes the portal is configured with: invoice history and payment
//   method updates on (an `unpaid` subscription's invoice paid), subscription cancellation on, and
//   pause/resume on where subscriptions may pause (a `paused` one resumed).
// - A user's click waits up to `CHECKOUT_MS`, 25 seconds, on Stripe at its worst.
// - A 429's `Retry-After` is not read, and retries wait 0.5 then 1 second, without jitter.
// - Stripe's webhook body is read whole, to its limit, with no time limit of its own.
// - `stripe_customers` is not pruned when an installation goes.
// - `Billing.unsynced` and `unsyncedCount` scan `billing` each minute: no index on its status.
// - Under a tracer, Effect sends `b3` and `traceparent` headers to Stripe.
// - A hosted deployment needs Workers' paid plan: a seat sync's `SYNC_CALLS`, 63 subrequests, and
//   a checkout's `CHECKOUT_CALLS` pass the free plan's 50.
//
// At cutover:
//
// - Postgres keeps `trial_end`, `seats.added_at` and `fair_use.at` in seconds; D1 keeps
//   milliseconds: multiply by 1000.
// - Before the Worker takes traffic, the runbook expires every open checkout session the Rust
//   made: page `GET /v1/checkout/sessions?status=open&limit=100&expand[]=data.line_items`
//   (`starting_after` the last id while `has_more`); for each whose line item's price is of
//   MergeLoop's product and whose `client_reference_id` names an installation (the Rust's
//   Checkout sets both), `POST /v1/checkout/sessions/{id}/expire` with
//   `Idempotency-Key: mergeloop-cutover-expire-{id}`. Those sessions are for no customer this code
//   knows, so none would be read again.
// - A workspace's stored customer, migrated with its subscription, is its customer here: its
//   subscriptions are read, so one made of a Rust session is seen.
import type { Subscription } from "@mergeloop/workspace";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { StripeFailed } from "./StripeErrors.ts";
import { send } from "./StripeHttp.ts";
import {
  asStr,
  at,
  type CheckoutArgs,
  checkoutForm,
  customerForm,
  type Form,
  hasMore,
  listOf,
  portalForm,
  readSession,
  readSubscription,
  type SessionRead,
  type SubscriptionRead,
  seatsForm,
  sessionUrl,
  subscriptionPath,
  Unread,
  type Value,
  verifySignature,
} from "./StripeWire.ts";

export { StripeFailed } from "./StripeErrors.ts";

/** A subscription as Stripe has it now, and the installation it is MergeLoop's for, if any. */
export interface SubscriptionNow {
  readonly subscription: Subscription;
  /**
   * The installation it is for: named by its metadata, and its seat MergeLoop's price. `None` for
   * another product's, on the account Stripe shares between them.
   */
  readonly installationId: Option.Option<number>;
  /** When Stripe made it, unix seconds: of two, the newer. */
  readonly created: number;
}

/** A checkout session of a customer's, as Stripe lists it. */
export type CheckoutSession = SessionRead;

export interface StripeApi {
  /** Whether `signature` (`Stripe-Signature`) signs `body`, at `nowSecs`, with the webhook secret. */
  readonly verify: (signature: string, body: Uint8Array, nowSecs: number) => Effect.Effect<boolean>;
  /** `Stripe::checkout`'s form, with the deployment's price. */
  readonly checkoutForm: (args: Omit<CheckoutArgs, "price">) => Form;
  /**
   * The workspace's Stripe customer, made under a key of the installation's own and `spentKeys`, the
   * times Stripe replayed a 500 kept under the keys before it, so a request sent again, by
   * anyone, gets the same customer back while Stripe keeps the key.
   */
  readonly createCustomer: (
    installationId: number,
    spentKeys: number,
  ) => Effect.Effect<string, StripeFailed>;
  /**
   * The customer's subscriptions of MergeLoop's product, every status, newest first: every page,
   * up to `SUBSCRIPTION_PAGES`; past them, refused, not read in part.
   */
  readonly subscriptionsOf: (
    customer: string,
  ) => Effect.Effect<ReadonlyArray<SubscriptionNow>, StripeFailed>;
  /** The customer's open checkout sessions, all of them; more than a page, refused. */
  readonly openSessionsOf: (
    customer: string,
  ) => Effect.Effect<ReadonlyArray<CheckoutSession>, StripeFailed>;
  /** The customer's newest checkout session, of any status, if any. */
  readonly newestSessionOf: (
    customer: string,
  ) => Effect.Effect<Option.Option<string>, StripeFailed>;
  /** A checkout session for `form`, under `key`: its URL, and its id when Stripe gave one. */
  readonly createCheckout: (
    form: Form,
    key: string,
  ) => Effect.Effect<
    { readonly url: string; readonly session: Option.Option<string> },
    StripeFailed
  >;
  /** Expires an open checkout session, so no one completes it. */
  readonly expireCheckout: (id: string) => Effect.Effect<void, StripeFailed>;
  /** The customer portal's URL. */
  readonly portal: (customer: string, returnUrl: string) => Effect.Effect<string, StripeFailed>;
  /** The subscription as Stripe has it now. */
  readonly subscription: (id: string) => Effect.Effect<SubscriptionNow, StripeFailed>;
  /** Bills `s` for `seats` from now, its proration by `s.quantity`: `Stripe::set_seats`. */
  readonly setSeats: (
    s: { readonly id: string; readonly item: string; readonly quantity: number },
    seats: number,
  ) => Effect.Effect<void, StripeFailed>;
}

/** A page of a list, Stripe's most. */
export const PAGE = 100;
/** How many pages of a customer's subscriptions are read: more, and the checkout is refused. */
export const SUBSCRIPTION_PAGES = 2;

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

/** A binding, as the Rust's `var` reads one: empty is unset. */
const binding = <A>(config: Config.Config<A>, empty: (a: A) => boolean) =>
  Effect.map(
    Config.option(config),
    Option.filter((a) => !empty(a)),
  );

/** `stripe()`: the three, or none; some but not all stops the deployment. */
export const stripeConfig: Effect.Effect<
  Option.Option<StripeConfig>,
  Config.ConfigError
> = Effect.gen(function* () {
  const key = yield* binding(Config.Redacted(STRIPE_ENV[0]), (r) => Redacted.value(r) === "");
  const hook = yield* binding(Config.Redacted(STRIPE_ENV[1]), (r) => Redacted.value(r) === "");
  const price = yield* binding(Config.String(STRIPE_ENV[2]), (s) => s === "");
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

/** The largest Stripe seconds whose milliseconds JavaScript holds exactly. */
const MAX_SECS = BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1000));

const unread = (u: Unread) => new StripeFailed({ message: u.message, down: false });

/** A subscription read out of Stripe's answer, its times in the store's milliseconds. */
const nowOf = (product: string, read: SubscriptionRead): SubscriptionNow => {
  const trial = read.trialEnd;
  const installation = read.installationId;
  return {
    subscription: {
      customer: read.customer,
      id: read.id,
      item: read.item,
      status: read.status,
      quantity: read.quantity,
      trialEnd:
        trial !== undefined && trial >= 0n && trial <= MAX_SECS
          ? Option.some(Number(trial) * 1000)
          : Option.none(),
    },
    installationId:
      installation !== undefined &&
      installation <= BigInt(Number.MAX_SAFE_INTEGER) &&
      read.product === product
        ? Option.some(Number(installation))
        : Option.none(),
    created:
      read.created !== undefined && read.created >= 0n && read.created <= MAX_SECS
        ? Number(read.created)
        : 0,
  };
};

/** The live calls, over `client`. */
export const make = (config: StripeConfig, client: HttpClient.HttpClient): StripeApi => {
  const post = (path: string, form: Form, key: string) =>
    send(client, config, { method: "POST", path, form, idempotencyKey: key });
  const get = (path: string) => send(client, config, { method: "GET", path });
  // MergeLoop's product: the configured price's. A price's product never changes
  // (`docs.stripe.com/api/prices/update` has no `product`), so it is asked once an isolate.
  let product: string | undefined;
  const productOf = Effect.suspend(() =>
    product !== undefined
      ? Effect.succeed(product)
      : Effect.flatMap(get(`/v1/prices/${encodeURIComponent(config.price)}`), (p) => {
          const id = asStr(at(p, "product"));
          if (id === undefined) return Effect.fail(unread(new Unread("price product")));
          product = id;
          return Effect.succeed(id);
        }),
  );
  const subscription = (s: Value) =>
    Effect.flatMap(productOf, (mine) => {
      const read = readSubscription(s);
      return read instanceof Unread ? Effect.fail(unread(read)) : Effect.succeed(nowOf(mine, read));
    });
  const session = (s: Value) => {
    const read = readSession(s);
    return read instanceof Unread ? Effect.fail(unread(read)) : Effect.succeed(read);
  };
  const tooMany = (what: string) =>
    new StripeFailed({ message: `${what}: more than MergeLoop reads`, down: false });
  return {
    verify: (signature, body, nowSecs) =>
      Effect.promise(() =>
        verifySignature(Redacted.value(config.webhookSecret), signature, body, BigInt(nowSecs)),
      ),
    checkoutForm: (args) => checkoutForm({ ...args, price: config.price }),
    createCustomer: (installationId, spentKeys) =>
      Effect.flatMap(
        post(
          "/v1/customers",
          customerForm(installationId),
          `mergeloop-customer-${installationId}${spentKeys === 0 ? "" : `-${spentKeys}`}`,
        ),
        (c) => {
          const id = asStr(at(c, "id"));
          return id === undefined
            ? Effect.fail(unread(new Unread("customer id")))
            : Effect.succeed(id);
        },
      ),
    subscriptionsOf: (customer) =>
      Effect.gen(function* () {
        const all: Array<SubscriptionNow> = [];
        let after = "";
        for (let page = 0; page < SUBSCRIPTION_PAGES; page++) {
          const list = yield* get(
            `/v1/subscriptions?customer=${encodeURIComponent(customer)}&status=all&limit=${PAGE}${after}`,
          );
          const read = listOf(list);
          for (const s of read) all.push(yield* subscription(s));
          if (!hasMore(list)) {
            return all.filter(
              (s) => s.subscription.customer === customer && Option.isSome(s.installationId),
            );
          }
          const last = asStr(at(read.at(-1) ?? null, "id"));
          if (last === undefined) break;
          after = `&starting_after=${encodeURIComponent(last)}`;
        }
        return yield* tooMany("/v1/subscriptions");
      }),
    openSessionsOf: (customer) =>
      Effect.flatMap(
        get(
          `/v1/checkout/sessions?customer=${encodeURIComponent(customer)}&status=open&limit=${PAGE}`,
        ),
        (list) =>
          hasMore(list)
            ? Effect.fail(tooMany("/v1/checkout/sessions"))
            : Effect.map(Effect.forEach(listOf(list), session), (all) =>
                // Stripe's filter, and ours: a session not open is no one's to complete.
                all.filter((s) => s.status === "open"),
              ),
      ),
    newestSessionOf: (customer) =>
      Effect.flatMap(
        get(`/v1/checkout/sessions?customer=${encodeURIComponent(customer)}&limit=1`),
        (list) => {
          const first = listOf(list)[0];
          return first === undefined
            ? Effect.succeed(Option.none<string>())
            : Effect.map(session(first), (s) => Option.some(s.id));
        },
      ),
    createCheckout: (form, key) =>
      Effect.flatMap(post("/v1/checkout/sessions", form, key), (s) => {
        const url = sessionUrl(s);
        if (url instanceof Unread) return Effect.fail(unread(url));
        const session = Option.fromNullishOr(asStr(at(s, "id")));
        return Effect.succeed({ url, session });
      }),
    expireCheckout: (id) =>
      Effect.asVoid(
        post(
          `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`,
          [],
          `mergeloop-expire-${id}`,
        ),
      ),
    portal: (customer, returnUrl) =>
      Effect.flatMap(
        post(
          "/v1/billing_portal/sessions",
          portalForm(customer, returnUrl),
          `mergeloop-portal-${crypto.randomUUID()}`,
        ),
        (s) => {
          const url = sessionUrl(s);
          return url instanceof Unread ? Effect.fail(unread(url)) : Effect.succeed(url);
        },
      ),
    subscription: (id) =>
      Effect.flatMap(productOf, () => Effect.flatMap(get(subscriptionPath(id)), subscription)),
    setSeats: (s, seats) =>
      Effect.asVoid(
        post(subscriptionPath(s.id), seatsForm(s, seats), `mergeloop-seats-${crypto.randomUUID()}`),
      ),
  };
};

/** Hosted billing's Stripe; `None` where billing is off. */
export class Stripe extends Context.Service<Stripe, Option.Option<StripeApi>>()(
  "@mergeloop/handlers/Stripe",
) {
  /** No billing: self-hosted. */
  static readonly off: Layer.Layer<Stripe> = Layer.succeed(Stripe, Option.none());

  /** Billing on, Stripe called over the `HttpClient`. */
  static readonly layer = (
    config: StripeConfig,
  ): Layer.Layer<Stripe, never, HttpClient.HttpClient> =>
    Layer.effect(
      Stripe,
      Effect.map(Effect.service(HttpClient.HttpClient), (client) =>
        Option.some(make(config, client)),
      ),
    );

  /** On where Stripe's bindings are set, over the Worker's `fetch`; else off. */
  static readonly layerConfig: Layer.Layer<Stripe, Config.ConfigError> = Layer.unwrap(
    Effect.map(stripeConfig, (c) =>
      Option.isSome(c)
        ? Stripe.layer(c.value).pipe(Layer.provide(FetchHttpClient.layer))
        : Stripe.off,
    ),
  );
}
