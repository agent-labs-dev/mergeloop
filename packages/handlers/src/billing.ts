// The workspace's plan: `billing`, `checkout`, `portal`, `free_seat` and Stripe's `webhook` of
// `crates/web/src/billing.rs`, over `crates/billing/src/lib.rs`'s `Billing`, and its `sync` of
// seats (`syncSeats`, the Worker's `seats` cron). Each route but the webhook is a call across the
// workspace: a signed-in user's of it only, and `checkout`, `portal` and `free_seat` an owner's
// (`owners.ts`), asked of GitHub first. Off, where no `Stripe` is bound, `billing` reads
// `null` and the rest are 404 `billing is off`, and `syncSeats` does nothing. `Stripe.ts` says
// what holds and how this differs from the Rust.
//
// What a cut leaves, after each call, and why sending the request again is safe. Nothing a
// request learns of Stripe is kept but the workspace's customer, so a request sent again reads
// Stripe again and finds what the cut left:
//
// - checkout: the reads (the account, the subscription, the seats, the customer recorded) change
//   nothing. The customer made, under the installation's key: cut before its record, the next
//   asks under the same key and gets it back. The subscriptions, the open sessions, the newest
//   session read: nothing. An open session of another form expired: the next finds it gone. A
//   session made: the next finds it open, of its form, and hands it back. The last look: nothing,
//   or the session it made expired, which the next finds gone.
// - portal: the account and the customer read, then one portal session under a key of the
//   request's own: a repeat makes another session, which charges nothing.
// - webhook: Stripe's subscription read, the stored one's too where it is another, the
//   workspace's written in place of the one read, then read again. Cut anywhere: what is stored
//   is what Stripe said at some read, and Stripe, having no answer, sends the event again.
// - seat sync: per workspace, Stripe read, the seats counted, the hold checked, the seats set in
//   Stripe only if Stripe's differ, then the store's quantity and the run's place. Cut after the
//   set: the next sync reads Stripe's quantity already right, sets nothing, and writes the store.
//   A run cut keeps the hold until its time, past its budget.
//
// Each route's worst case, within its budget (`withBudget`) on the monotonic clock; a call to
// Stripe is up to `ATTEMPTS` requests:
//
// - billing: no Stripe; D1 the subscription, the customer recorded where none is stored, and
//   `SEAT_PAGES` pages of seats. free_seat: the seat's delete, then the same.
// - checkout: `CHECKOUT_STRIPE_CALLS`, 24 calls, `CHECKOUT_CALLS` 72 requests, in `CHECKOUT_MS`,
//   with two customers: MergeLoop's product, once an isolate; each customer's subscriptions, two
//   pages each; each of `CREATE_ROUNDS` rounds the open sessions, `EXPIRES` expired, the newest
//   session, one made, the open sessions again and the one made expired; the subscriptions
//   again; one session expired. Commonly: a first checkout makes its customer, reads its
//   subscriptions, its open and its newest session, makes one, reads the open ones again, and
//   reads its subscriptions again: 7 calls; a click sent again, its session open and alone, reads
//   the subscriptions, the open sessions and the subscriptions again: 3. A refusal costs what it
//   does: the reads before, the session asked for once. D1: the account, the subscription and
//   seat count, the customer read and recorded, the subscription again: 6 statements.
// - portal: 1 call: `PORTAL_CALLS` in `PORTAL_MS`. D1: the account, the subscription, the
//   customer recorded where none is stored: 3.
// - webhook: MergeLoop's product once an isolate, the event's subscription, then each of
//   `WEBHOOK_WRITES` rounds the stored one's and the written one's: 6 calls, `WEBHOOK_CALLS` 18
//   requests, in `WEBHOOK_MS`. D1: each round the stored subscription read and one written: 4.
// - seat sync: MergeLoop's product, then `SYNC_PAGE` workspaces, a read and a set each:
//   `SYNC_CALLS` 63 requests, in `SYNC_MS`, counted from before the hold. D1: the hold, its place,
//   two pages at most, per workspace the seats, the hold's check, the quantity and the place (4),
//   the count still due, the release: 46.
import {
  type ApiError,
  BadGateway,
  BadRequest,
  Conflict,
  NotFound,
  Unauthorized,
} from "@mergeloop/api/errors";
import { BillingHandlers } from "@mergeloop/api/handlers";
import type { BillingViews } from "@mergeloop/api/routes";
import { AuthConfig } from "@mergeloop/auth";
import type { StoreError } from "@mergeloop/store/errors";
import {
  Billing,
  StripeLedger,
  type Subscription,
  type Unsynced,
  Workspaces,
} from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { internal, workspace } from "./common.ts";
import { onOneClock } from "./OneClock.ts";
import { Owners, type OwnersShape } from "./owners.ts";
import {
  type CheckoutSession,
  Stripe,
  type StripeApi,
  type StripeFailed,
  SUBSCRIPTION_PAGES,
  type SubscriptionNow,
} from "./Stripe.ts";
import { ATTEMPTS, budgetLeft, budgetSpent, withBudget } from "./StripeHttp.ts";
import { encodeForm, FORM_MARK, type Form } from "./StripeWire.ts";
import { upstreamFailed } from "./upstream.ts";

type BillingView = BillingViews.BillingView;

const storeFailed = internal("the store");

/** `mergepatrol_billing`'s plan. */
export const PRICE_USD = 15;
export const TRIAL_DAYS = 14;
export const FAIR_USE_PRS = 100;
export const FAIR_USE_JOBS = 50;

const DAY_SECS = 24 * 60 * 60;

/**
 * The most pages of seats a view lists: `SEAT_PAGES` of `SEAT_PAGE`. Past them the view lists
 * the first, and the log says so: the Rust lists every seat, in one statement D1 would not cap.
 */
export const SEAT_PAGE = 1000;
export const SEAT_PAGES = 10;

/** `PricingView::new`. */
const pricing: BillingViews.PricingView = {
  price_usd: PRICE_USD,
  trial_days: TRIAL_DAYS,
  fair_use_prs: FAIR_USE_PRS,
  fair_use_jobs: FAIR_USE_JOBS,
};

const off = () => new NotFound({ message: "billing is off" });

/**
 * `stripe_error`, at a route's edge: Stripe failing is 502 with `upstreamFailed`'s sentence for
 * `step`, Stripe's words, its secrets struck out, in the log alone. The Rust shows them.
 */
const stripeFailed =
  (step: string) =>
  <A, E, R>(self: Effect.Effect<A, E | StripeFailed, R>): Effect.Effect<A, E | BadGateway, R> =>
    Effect.catchIf(
      self,
      (e): e is StripeFailed => (e as { readonly _tag?: string })._tag === "StripeFailed",
      (e) =>
        upstreamFailed({
          upstream: "Stripe",
          step,
          detail: e.message,
          annotations: e.status === undefined ? {} : { status: e.status },
        }),
    ) as Effect.Effect<A, E | BadGateway, R>;

/** A checkout's step, as its caller is told it. */
export const CHECKOUT_STEP = "started a checkout";
/** The portal's. */
export const PORTAL_STEP = "opened the billing portal";

type Deps = {
  readonly billing: Context.Service.Shape<typeof Billing>;
  readonly workspaces: Context.Service.Shape<typeof Workspaces>;
  readonly ledger: Context.Service.Shape<typeof StripeLedger>;
  readonly stripe: Option.Option<StripeApi>;
  /** Where users reach the dashboard, no trailing `/`. */
  readonly publicUrl: string;
};

/**
 * How many times a checkout makes its session at most, and its customer: once more where Stripe
 * answered that another request's session of the same key holds it (`idempotency_error`, 409) or
 * failed, so the customer's sessions are read again first; a key moves on only past a 500 Stripe
 * replays (`spentKey`).
 */
export const CREATE_ROUNDS = 2;
/** The most open sessions a checkout expires in a round: more, and it is refused. */
export const EXPIRES = 2;
/**
 * A checkout's calls to Stripe at most, with two customers (a stored one the Rust's Checkout
 * made, and the recorded one): MergeLoop's product, once an isolate; each customer's
 * subscriptions, `SUBSCRIPTION_PAGES` each; each round the open sessions, `EXPIRES` expired, the
 * newest session, one made, the open sessions again and the one made expired; the subscriptions
 * again, and the session expired. With one customer
 * made now, fewer: its making, `CREATE_ROUNDS`, takes the second customer's pages. Each call up
 * to `ATTEMPTS` requests.
 */
export const CHECKOUT_STRIPE_CALLS =
  1 + 2 * SUBSCRIPTION_PAGES + CREATE_ROUNDS * (5 + EXPIRES) + 2 * SUBSCRIPTION_PAGES + 1;
export const CHECKOUT_CALLS = CHECKOUT_STRIPE_CALLS * ATTEMPTS;
export const CHECKOUT_MS = 25_000;
export const PORTAL_CALLS = ATTEMPTS;
export const PORTAL_MS = 25_000;
/** The webhook writes Stripe's state at most this often. */
export const WEBHOOK_WRITES = 2;
/**
 * MergeLoop's product, once an isolate; the event's subscription; for each write, the stored
 * one's and the written one's.
 */
export const WEBHOOK_CALLS = (2 + 2 * WEBHOOK_WRITES) * ATTEMPTS;
export const WEBHOOK_MS = 15_000;
/** How many unsynced subscriptions one sync takes. */
export const SYNC_PAGE = 10;
/** MergeLoop's product, once an isolate; a read and a set for each workspace. */
export const SYNC_CALLS = (1 + 2 * SYNC_PAGE) * ATTEMPTS;
/** A sync's budget, counted from before it takes the hold. */
export const SYNC_MS = 40_000;
/**
 * How long one sync holds the one sync: past its budget's end, by which its last call to Stripe
 * has ended, and under the cron's minute.
 */
export const SYNC_HOLD_MS = 55_000;
/** The longest a sync waits to let its hold go: past it, the hold ends at its own time. */
export const RELEASE_MS = 5_000;

/** `Access::of`, as the view says it, with the trial's days left at `nowMs`. */
const accessOf = (
  s: Option.Option<{ readonly status: string; readonly trialEnd: Option.Option<number> }>,
  nowMs: number,
): Pick<BillingView, "access" | "trial_days_left"> => {
  if (Option.isNone(s)) return { access: "new", trial_days_left: null };
  switch (s.value.status) {
    case "trialing": {
      // Stripe's seconds, kept as milliseconds; the Rust's clock reads whole seconds.
      const endsAt = Math.floor(Option.getOrElse(s.value.trialEnd, () => 0) / 1000);
      const left = Math.max(endsAt - Math.floor(nowMs / 1000), 0);
      return { access: "trial", trial_days_left: Math.ceil(left / DAY_SECS) };
    }
    case "active":
    case "past_due":
      return { access: "subscribed", trial_days_left: null };
    default:
      return { access: "ended", trial_days_left: null };
  }
};

/** Whether the subscription lets the queue run: `Access::live`. */
const live = (s: { readonly status: string }) =>
  s.status === "trialing" || s.status === "active" || s.status === "past_due";

/**
 * Whether Stripe may still bill the subscription, now or once paid: every status but the two it
 * never leaves. A checkout beside one would be a second subscription.
 */
const bills = (s: { readonly status: string }) =>
  s.status !== "canceled" && s.status !== "incomplete_expired";

/** The seats, by login ignoring ASCII case, a page at a time: at most `SEAT_PAGES`. */
const seatsOf = (d: Deps, id: number) =>
  Effect.gen(function* () {
    const all: Array<string> = [];
    let after = Option.none<string>();
    for (let page = 0; page < SEAT_PAGES; page++) {
      const read = yield* d.billing.seats(id, SEAT_PAGE, after);
      all.push(...read.rows);
      if (Option.isNone(read.next)) return all;
      after = read.next;
    }
    yield* Effect.logWarning("the billing view lists only the first seats").pipe(
      Effect.annotateLogs({ installation: id, listed: all.length }),
    );
    return all;
  });

/** `view`: the plan at the request's instant. */
const view = (d: Deps, id: number): Effect.Effect<BillingView, ApiError> =>
  Effect.gen(function* () {
    const subscription = yield* d.billing.subscription(id);
    const seats = yield* seatsOf(d, id);
    // The portal opens for the workspace's customer, stored with a subscription or recorded.
    const customer = Option.isSome(subscription)
      ? true
      : Option.isSome(yield* d.ledger.customer(id));
    return {
      ...accessOf(subscription, yield* Clock.currentTimeMillis),
      seats,
      pricing,
      manageable: customer,
    };
  }).pipe(Effect.mapError(storeFailed));

/** The Stripe of a deployment with billing, else 404 `billing is off`. */
const on = (d: Deps): Effect.Effect<StripeApi, ApiError> =>
  Option.match(d.stripe, { onNone: () => Effect.fail(off()), onSome: Effect.succeed });

/** `account`: the workspace's GitHub account, which names it in the dashboard's URLs. */
const account = (d: Deps, id: number): Effect.Effect<string, ApiError> =>
  d.workspaces.workspaces([id]).pipe(
    Effect.mapError(storeFailed),
    Effect.flatMap((ws) =>
      ws[0] === undefined
        ? Effect.fail(new NotFound({ message: "no such workspace" }))
        : Effect.succeed(ws[0].account),
    ),
  );

/** The Stripe subscription a webhook's event is about, as `Billing::webhook` finds it. */
const subscriptionOf = (event: unknown): Option.Option<string> => {
  const at = (v: unknown, k: string): unknown =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)[k]
      : undefined;
  const object = at(at(event, "data"), "object");
  const type = at(event, "type");
  const t = typeof type === "string" ? type : "";
  const id =
    t === "checkout.session.completed"
      ? at(object, "subscription")
      : t.startsWith("customer.subscription.")
        ? at(object, "id")
        : undefined;
  return typeof id === "string" ? Option.some(id) : Option.none();
};

/** `settings_url`: the workspace's settings page, where Stripe sends the browser back. */
const settingsUrl = (d: Deps, account: string) => `${d.publicUrl}/${account}/settings`;

/**
 * Whether Stripe kept a 500 under the request's key and gave it back again
 * (`Idempotent-Replayed: true`): every request sent with that key hears the same, so all move to
 * the same next key on it, and no request moves alone. A 502, 503 or 504, a 409 or a lost reply
 * says nothing about the key, and it is kept.
 */
const spentKey = (e: StripeFailed) => e.status === 500 && e.replayed === true;

/**
 * The workspace's Stripe customer, every checkout's for it: the one recorded; else the stored
 * subscription's (a workspace that subscribed through the Rust, whose Checkout made it); else one
 * made now, under the installation's own key, and recorded, as Stripe now holds it. A cut after
 * Stripe made it and before the record: the next checkout asks again under the same key, and
 * Stripe gives the same back while it keeps the key; past that, at worst a customer no session
 * was ever made for. A 500 Stripe keeps under the key moves every request to the next
 * (`spentKey`); a customer Stripe made of it after all is one no session is ever made for.
 */
const customerOf = (
  d: Deps,
  stripe: StripeApi,
  id: number,
  stored: Option.Option<Subscription>,
): Effect.Effect<string, ApiError | StripeFailed> =>
  Effect.gen(function* () {
    const known = yield* d.ledger.customer(id).pipe(Effect.mapError(storeFailed));
    if (Option.isSome(known)) return known.value;
    if (Option.isSome(stored)) return stored.value.customer;
    for (let spentKeys = 0; ; spentKeys++) {
      const made = yield* Effect.result(stripe.createCustomer(id, spentKeys));
      if (made._tag === "Success") {
        return yield* d.ledger.recordCustomer(id, made.success).pipe(Effect.mapError(storeFailed));
      }
      if (!spentKey(made.failure) || spentKeys + 1 >= CREATE_ROUNDS) {
        return yield* made.failure;
      }
    }
  });

/** The digest a session's form is known by again: hex SHA-256 of its bytes, the first 32. */
const digestOf = (form: Form): Effect.Effect<string> =>
  Effect.promise(async () => {
    const bytes = new TextEncoder().encode(encodeForm(form));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return [...hash.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  });

/**
 * Two subscriptions that bill, for one workspace: a double charge only an operator can undo
 * (refund one, cancel it). Said as an error each time it is seen, never acted on here.
 */
const twoBill = (installation: number, billing: ReadonlyArray<SubscriptionNow>) =>
  billing.length < 2
    ? Effect.void
    : Effect.logError("two subscriptions bill one workspace").pipe(
        Effect.annotateLogs({
          installation,
          subscriptions: billing.map((s) => s.subscription.id).join(","),
        }),
      );

/** The workspace's customer: its stored subscription's, else the one recorded. */
const knownCustomer = (d: Deps, id: number): Effect.Effect<Option.Option<string>, ApiError> =>
  Effect.gen(function* () {
    const stored = yield* d.billing.subscription(id).pipe(Effect.mapError(storeFailed));
    if (Option.isSome(stored)) return Option.some(stored.value.customer);
    return yield* d.ledger.customer(id).pipe(Effect.mapError(storeFailed));
  });

/** Expires an open session; one that stopped being open meanwhile is no longer anyone's to pay. */
const expireOpen = (stripe: StripeApi, id: string) =>
  Effect.catchIf(
    stripe.expireCheckout(id),
    (e) => e.status === 400 && !e.down,
    () => Effect.void,
  );

/** The session a checkout may hand back, once no subscription bills (the caller's last look). */
interface Opened {
  readonly url: string;
  readonly session: string;
}

/** Another checkout of the customer's made a session beside this one's: both are expired. */
export const TRY_AGAIN = "another checkout started at the same time: try again";

/**
 * The customer's one open session, for `form`: a request hands a session on only when a read it
 * made after that session existed finds it the customer's only open session (`alone`). The
 * caller then reads the subscriptions, and hands it out only if none bills. Nothing here relies
 * on the order Stripe lists sessions in, or on when each was made:
 *
 * - Two sessions handed out, S and T, each by a read finding it alone: the later read found the
 *   earlier one's session no longer open, so it was paid (and its subscription bills before the
 *   later request reads the subscriptions, which refuses) or expired (no one pays it). One is paid
 *   at most.
 * - A request that finds any other open session after its make expires its own and reads again,
 *   in its next round, or answers `TRY_AGAIN` after its last; two that each see the other both
 *   do. Each round starts by expiring every open session but one of this form. So once every
 *   request has answered, one session at most is open, if every expire Stripe was asked for was
 *   done (else the request failed, and the session it left was never handed out).
 *
 * A session is made under a key of the customer's newest session, of any status, and of the 500s
 * Stripe kept under the keys before it (`spentKey`): requests that read the same newest share one
 * session, which saves a make; requests that read different ones each make one, and the rule above
 * keeps one at most. Nothing of it is kept here: the next checkout reads Stripe again.
 */
export const openSession = (
  stripe: StripeApi,
  customer: string,
  form: Form,
  mark: string,
): Effect.Effect<Opened, ApiError | StripeFailed> =>
  Effect.gen(function* () {
    /** The one open session, if the customer has exactly one and it is of this form. */
    const alone = (open: ReadonlyArray<CheckoutSession>) => {
      const only = open.length === 1 ? open[0] : undefined;
      return only?.form === mark && only.url !== undefined
        ? Option.some({ url: only.url, session: only.id })
        : Option.none();
    };
    let spentKeys = 0;
    for (let round = 0; ; round++) {
      const last = round + 1 >= CREATE_ROUNDS;
      const open = yield* stripe.openSessionsOf(customer);
      const found = alone(open);
      if (Option.isSome(found)) return found.value;
      const mine = open.find((s) => s.form === mark && s.url !== undefined);
      const others = open.filter((s) => s !== mine);
      if (others.length > EXPIRES) {
        return yield* new BadGateway({
          message: "/v1/checkout/sessions: more open than MergeLoop expires",
        });
      }
      for (const s of others) yield* expireOpen(stripe, s.id);
      // One of this form beside others now expired: the next round reads whether it is alone.
      if (mine !== undefined) {
        if (last) return yield* new BadGateway({ message: TRY_AGAIN });
        continue;
      }
      const newest = yield* stripe.newestSessionOf(customer);
      const key = `mergeloop-checkout-${customer}-${Option.getOrElse(newest, () => "none")}-${spentKeys}`;
      const made = yield* Effect.result(stripe.createCheckout(form, key));
      if (made._tag === "Success") {
        const after = yield* stripe.openSessionsOf(customer);
        const kept = alone(after);
        if (Option.isSome(kept)) return kept.value;
        // Another's beside it (another request's, or this one's own sent twice where Stripe kept
        // no key): this one's goes, whatever the order. None open: it was paid or expired since.
        // Either way the next round reads again, and finds one alone or makes one.
        if (after.length > 0 && Option.isSome(made.success.session)) {
          yield* expireOpen(stripe, made.success.session.value);
        }
        if (last) return yield* new BadGateway({ message: TRY_AGAIN });
        continue;
      }
      const e = made.failure;
      const again = (e.down && !e.spent) || e.type === "idempotency_error";
      if (!again || last) return yield* e;
      if (spentKey(e)) spentKeys++;
    }
  });

export const make = (d: Deps, owners: OwnersShape) =>
  onOneClock(
    BillingHandlers.of({
      billing: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* workspace(params.id);
          if (Option.isNone(d.stripe)) return null;
          return yield* view(d, id);
        }),
      // The workspace first, then billing being on, then the owner rule: one who cannot see the
      // workspace is answered as before, billing off says so asking GitHub nothing, and Stripe's
      // budget starts once the rule has answered, so GitHub's time is never Stripe's.
      checkout: ({ params }) =>
        Effect.gen(function* () {
          yield* workspace(params.id);
          const stripe = yield* on(d);
          const id = yield* owners.write(params.id, "billing.checkout");
          return yield* Effect.gen(function* () {
            const name = yield* account(d, id);
            const [stored, seats] = yield* Effect.all([
              d.billing.subscription(id),
              d.billing.seatCount(id),
            ]).pipe(Effect.mapError(storeFailed));
            if (Option.isSome(stored) && live(stored.value)) {
              return yield* new BadGateway({ message: "already subscribed" });
            }
            const customer = yield* customerOf(d, stripe, id, stored);
            // Stripe's word, not the store's: a subscription whose webhook is late bills already.
            // The stored subscription's customer too, where the Rust's Checkout made another.
            const customers = [
              ...new Set([customer, ...Option.toArray(Option.map(stored, (s) => s.customer))]),
            ];
            const ofCustomers = Effect.map(
              Effect.forEach(customers, (c) => stripe.subscriptionsOf(c)),
              (each) => each.flat(),
            );
            const all = yield* ofCustomers;
            const before = all.filter((s) => bills(s.subscription));
            yield* twoBill(id, before);
            if (before.length > 0) return yield* new BadGateway({ message: "already subscribed" });
            const back = settingsUrl(d, name);
            const base = stripe.checkoutForm({
              installationId: id,
              customer,
              seats: Math.max(seats, 1),
              // A trial for a workspace that never subscribed, by the store and by Stripe.
              trialDays: Option.isNone(stored) && all.length === 0 ? TRIAL_DAYS : undefined,
              successUrl: `${back}?billing=subscribed`,
              cancelUrl: back,
            });
            const mark = yield* digestOf(base);
            const form: Form = [...base, [`metadata[${FORM_MARK}]`, mark]];
            const made = yield* openSession(stripe, customer, form, mark);
            // Read after the session was found alone: one completed before, of another session or
            // of the Rust's, bills by Stripe or by the store. Then this one goes, and no URL leaves.
            const now = yield* d.billing.subscription(id).pipe(Effect.mapError(storeFailed));
            const after = (yield* ofCustomers).filter((s) => bills(s.subscription));
            yield* twoBill(id, after);
            if (after.length > 0 || (Option.isSome(now) && live(now.value))) {
              yield* expireOpen(stripe, made.session);
              return yield* new BadGateway({ message: "already subscribed" });
            }
            yield* Effect.logInfo("checkout started").pipe(
              Effect.annotateLogs({ installation: id }),
            );
            return { url: made.url };
          }).pipe(stripeFailed(CHECKOUT_STEP), withBudget(CHECKOUT_CALLS, CHECKOUT_MS));
        }),
      // The workspace first, then billing being on, then the owner rule: one who cannot see the
      // workspace is answered as before, billing off says so asking GitHub nothing, and Stripe's
      // budget starts once the rule has answered, so GitHub's time is never Stripe's.
      portal: ({ params }) =>
        Effect.gen(function* () {
          yield* workspace(params.id);
          const stripe = yield* on(d);
          const id = yield* owners.write(params.id, "billing.portal");
          return yield* Effect.gen(function* () {
            const name = yield* account(d, id);
            // The workspace's customer, whether or not a subscription is stored yet: one a checkout
            // refuses, its subscription's webhook late, still reaches the portal.
            const customer = yield* knownCustomer(d, id);
            if (Option.isNone(customer)) {
              return yield* new Conflict({ message: "Not subscribed yet." });
            }
            const url = yield* stripe.portal(customer.value, settingsUrl(d, name));
            return { url };
          }).pipe(stripeFailed(PORTAL_STEP), withBudget(PORTAL_CALLS, PORTAL_MS));
        }),
      freeSeat: ({ params }) =>
        Effect.gen(function* () {
          yield* workspace(params.id);
          yield* on(d);
          const id = yield* owners.write(params.id, "billing.freeSeat");
          const freed = yield* d.billing
            .removeSeat(id, params.login)
            .pipe(Effect.mapError(storeFailed));
          if (!freed) return yield* new NotFound({ message: "no such seat" });
          yield* Effect.logInfo("seat freed").pipe(
            Effect.annotateLogs({ installation: id, login: params.login }),
          );
          return yield* view(d, id);
        }),
    }),
  );

/** Whether two reads of a subscription say the same. */
const same = (a: SubscriptionNow, b: SubscriptionNow) =>
  Option.getOrNull(a.installationId) === Option.getOrNull(b.installationId) &&
  stored(a.subscription, b.subscription);

/** Whether two subscriptions, as the store keeps them, are the same. */
const stored = (a: Subscription, b: Subscription) =>
  a.id === b.id &&
  a.customer === b.customer &&
  a.item === b.item &&
  a.status === b.status &&
  a.quantity === b.quantity &&
  Option.getOrNull(a.trialEnd) === Option.getOrNull(b.trialEnd);

/**
 * How much a subscription is the workspace's: 2, it gives access (`live`); 1, Stripe may still
 * bill it, though it gives none (`incomplete`, `unpaid`, `paused`); 0, it ended.
 */
const rank = (s: SubscriptionNow) => (live(s.subscription) ? 2 : bills(s.subscription) ? 1 : 0);

/**
 * Which of a workspace's two subscriptions is its own now: the higher rank; within one, the one
 * Stripe made later; else the greater id. A later one that does not give access never replaces
 * one that does.
 */
const newer = (a: SubscriptionNow, b: SubscriptionNow): boolean =>
  rank(a) !== rank(b)
    ? rank(a) > rank(b)
    : a.created !== b.created
      ? a.created > b.created
      : a.subscription.id > b.subscription.id;

/**
 * Stripe's webhook, `billing::webhook`: billing on, the signature over the body's bytes, then the
 * JSON, then the subscription it names as Stripe has it now. That is saved for the installation
 * it is MergeLoop's for unless the workspace's stored subscription is another that, asked of
 * Stripe too, is its newer (`newer`); saved only in place of the subscription read
 * (`replaceSubscription`), and read again after, to save again while Stripe changed meanwhile.
 * So what is stored is the workspace's newest subscription as Stripe said it at the last read,
 * whatever order events came in. The event's payload names the subscription and nothing else of
 * it is read. An event of no subscription, or of one that is no installation's of MergeLoop's
 * (another product's, on the shared account), changes nothing. Stripe failing is 500, the Rust's
 * `?`, so Stripe sends the event again.
 */
export const stripeWebhook = (
  d: Deps,
  signature: string,
  body: Uint8Array,
): Effect.Effect<void, ApiError> =>
  Effect.gen(function* () {
    const stripe = yield* on(d);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    if (!(yield* stripe.verify(signature, body, now))) {
      return yield* new Unauthorized({ message: "bad signature" });
    }
    const event = yield* Effect.try({
      try: () => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown,
      catch: () => new BadRequest({ message: "not JSON" }),
    });
    const id = subscriptionOf(event);
    if (Option.isNone(id)) return;
    const read = (sid: string) =>
      stripe.subscription(sid).pipe(Effect.mapError(internal("Stripe")));
    let found = yield* read(id.value);
    for (let writes = 0; ; ) {
      if (Option.isNone(found.installationId)) {
        yield* Effect.logDebug("a subscription that is no workspace's of MergeLoop's");
        return;
      }
      const installation = found.installationId.value;
      const now = yield* d.billing.subscription(installation).pipe(Effect.mapError(storeFailed));
      let winner = found;
      if (Option.isSome(now) && now.value.id !== found.subscription.id) {
        const other = yield* Effect.result(stripe.subscription(now.value.id));
        if (other._tag === "Failure") {
          // Stripe has no such subscription: the stored one is no one's now. Else Stripe failed.
          if (!(other.failure.status === 404 && !other.failure.down)) {
            return yield* internal("Stripe")(other.failure);
          }
        } else if (Option.getOrNull(other.success.installationId) === installation) {
          yield* twoBill(
            installation,
            [other.success, found].filter((s) => bills(s.subscription)),
          );
          if (newer(other.success, found)) winner = other.success;
        }
      }
      if (Option.isSome(now) && stored(now.value, winner.subscription)) return;
      const wrote = yield* d.billing
        .replaceSubscription(
          installation,
          winner.subscription,
          Option.map(now, (s) => s.id),
        )
        .pipe(Effect.mapError(storeFailed));
      writes++;
      if (wrote) {
        yield* Effect.logInfo("subscription").pipe(
          Effect.annotateLogs({ installation, status: winner.subscription.status }),
        );
      }
      const again = yield* read(winner.subscription.id);
      if (wrote && same(winner, again)) return;
      if (writes >= WEBHOOK_WRITES) {
        return yield* internal("Stripe")({
          _tag: "StripeFailed",
          message: "the subscription kept changing",
        });
      }
      found = again;
    }
  }).pipe(withBudget(WEBHOOK_CALLS, WEBHOOK_MS));

/** What one workspace's turn in a seat sync came to. */
type Turn = "billed" | "skipped" | "holdLost";

/**
 * One workspace's turn: Stripe's subscription read; another's, or none of MergeLoop's, skipped;
 * one Stripe ended stored as ended, only in place of the one read; else its seats counted now,
 * set in Stripe only if Stripe's differ and only while the run still holds the sync, by the clock
 * now, for as long as its budget has left, and the store's quantity set, only for the
 * subscription read, under the hold.
 */
const turn = (
  d: Deps,
  stripe: StripeApi,
  u: Unsynced,
  holder: string,
): Effect.Effect<Turn, StripeFailed | StoreError> =>
  Effect.gen(function* () {
    const fresh = yield* stripe.subscription(u.subscription.id);
    if (Option.getOrUndefined(fresh.installationId) !== u.installationId) {
      yield* Effect.logWarning(
        "a stored subscription Stripe says is no longer this workspace's",
      ).pipe(Effect.annotateLogs({ installation: u.installationId }));
      return "skipped";
    }
    const hold = () => Effect.map(Clock.currentTimeMillis, (now) => ({ holder, now }));
    if (!live(fresh.subscription)) {
      yield* d.billing.replaceSubscription(
        u.installationId,
        fresh.subscription,
        Option.some(u.subscription.id),
        yield* hold(),
      );
      return "skipped";
    }
    // The seats now, not as the page read them: a seat freed since is not billed.
    const seats = Math.max(yield* d.billing.seatCount(u.installationId), 1);
    if (fresh.subscription.quantity !== seats) {
      const left = yield* budgetLeft;
      const now = yield* Clock.currentTimeMillis;
      if (!(yield* d.ledger.holdsSeatSync(holder, now + Math.max(left.ms, 0)))) return "holdLost";
      yield* stripe.setSeats(fresh.subscription, seats);
    }
    const wrote = yield* d.billing.setQuantityOf(
      u.installationId,
      u.subscription.id,
      seats,
      yield* hold(),
    );
    if (!wrote) return "skipped";
    yield* Effect.logInfo("seats billed").pipe(
      Effect.annotateLogs({
        installation: u.installationId,
        from: fresh.subscription.quantity,
        to: seats,
      }),
    );
    return "billed";
  });

/**
 * `Billing::sync`: live subscriptions whose quantity is not their seats, `SYNC_PAGE` a run, each
 * billed for its seats (`turn`). Runs as `SWEEP_ONCE` does: its budget starts before it takes the
 * one sync's hold, and ends before the hold does, so no call of its to Stripe outlasts the hold;
 * each write to the store carries the hold, and a seat change is sent only while the store says
 * the hold is still its own, by the clock now, for what the budget has left; the release is
 * bounded. Each run starts after the installation the last got past, and passes only those it
 * asked Stripe about: when the budget is spent it stops there. One workspace's failure is logged
 * and the rest go on. A run's budget is whole when it starts, so it asks Stripe about one
 * workspace at least: every workspace due is reached within `due` runs whatever Stripe does,
 * and within ⌈due / `SYNC_PAGE`⌉ + 1 while Stripe answers within the budget. A run that leaves
 * workspaces due says how many. Off, nothing. Returns how many were billed.
 */
export const syncSeats = Effect.gen(function* () {
  const d = yield* billingDeps;
  if (Option.isNone(d.stripe)) return 0;
  const stripe = d.stripe.value;
  return yield* Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    const holder = crypto.randomUUID();
    if (!(yield* d.ledger.holdSeatSync(holder, start, start + SYNC_HOLD_MS))) {
      yield* Effect.logInfo("another seat sync is running: this one does nothing");
      return 0;
    }
    return yield* Effect.gen(function* () {
      const after = yield* d.ledger.seatSyncAfter;
      let rows = (yield* d.billing.unsynced(
        SYNC_PAGE,
        after > 0 ? Option.some(after) : Option.none(),
      )).rows;
      if (rows.length === 0 && after > 0)
        rows = (yield* d.billing.unsynced(SYNC_PAGE, Option.none())).rows;
      let billed = 0;
      for (const u of rows) {
        const sent = yield* budgetSpent;
        const done = yield* Effect.result(turn(d, stripe, u, holder));
        // Stripe never asked: the budget is spent. The cursor stays, for the next run.
        if ((yield* budgetSpent) === sent) break;
        if (done._tag === "Failure") {
          yield* Effect.logWarning("could not bill a workspace's seats").pipe(
            Effect.annotateLogs({ installation: u.installationId, error: done.failure.message }),
          );
        } else if (done.success === "holdLost") {
          yield* Effect.logWarning("the seat sync's hold is gone: this run stops");
          return billed;
        } else if (done.success === "billed") {
          billed++;
        }
        const now = yield* Clock.currentTimeMillis;
        yield* d.ledger.advanceSeatSync({ holder, now }, u.installationId);
      }
      const due = yield* d.billing.unsyncedCount;
      if (due > 0) {
        yield* Effect.logWarning("seats still due").pipe(Effect.annotateLogs({ due, billed }));
      }
      return billed;
    }).pipe(
      Effect.ensuring(
        Effect.ignore(
          Effect.timeoutOption(Effect.interruptible(d.ledger.releaseSeatSync(holder)), RELEASE_MS),
        ),
      ),
    );
  }).pipe(withBudget(SYNC_CALLS, SYNC_MS));
});

/** What the billing routes and Stripe's webhook run over. */
export const billingDeps = Effect.gen(function* () {
  return {
    billing: yield* Billing,
    workspaces: yield* Workspaces,
    ledger: yield* StripeLedger,
    stripe: yield* Stripe,
    publicUrl: (yield* AuthConfig).publicUrl,
  } satisfies Deps;
});

/** What `billingDeps` reads. */
export type BillingServices = Billing | Workspaces | StripeLedger | Stripe | AuthConfig;

export const BillingLive: Layer.Layer<BillingHandlers, never, BillingServices | Owners> =
  Layer.effect(
    BillingHandlers,
    Effect.gen(function* () {
      return make(yield* billingDeps, yield* Owners);
    }),
  );
