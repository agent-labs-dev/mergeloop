// The workspace's plan: `billing`, `checkout`, `portal`, `free_seat` and Stripe's `webhook` of
// `crates/web/src/billing.rs`, over `crates/billing/src/lib.rs`'s `Billing`. Each but the webhook
// is a call across the workspace: a signed-in user's of it only. Off, where no `Stripe` is
// bound, `billing` reads `null` and the rest are 404 `billing is off`.
//
// The view, and freeing a seat, read and write only the workspace database. Checkout, the portal
// and the webhook call Stripe (`Stripe`): their checks run first, then the port; the Worker's
// is not ported yet, so 501 there, before any write.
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
import { Billing, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { internal, workspace } from "./common.ts";
import { onOneClock } from "./OneClock.ts";
import { Stripe, type StripeApi, type StripeFailed } from "./Stripe.ts";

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

/** `stripe_error`: whatever Stripe said, as 502. */
const stripeError = <A, E, R>(
  self: Effect.Effect<A, E | StripeFailed, R>,
): Effect.Effect<A, Exclude<E, StripeFailed> | BadGateway, R> =>
  Effect.mapError(self, (e) =>
    (e as { readonly _tag?: string })._tag === "StripeFailed"
      ? new BadGateway({ message: (e as StripeFailed).message })
      : (e as Exclude<E, StripeFailed>),
  );

type Deps = {
  readonly billing: Context.Service.Shape<typeof Billing>;
  readonly workspaces: Context.Service.Shape<typeof Workspaces>;
  readonly stripe: Option.Option<StripeApi>;
};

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
    return {
      ...accessOf(subscription, yield* Clock.currentTimeMillis),
      seats,
      pricing,
      manageable: Option.isSome(subscription),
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

export const make = (d: Deps) =>
  onOneClock(
    BillingHandlers.of({
      billing: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* workspace(params.id);
          if (Option.isNone(d.stripe)) return null;
          return yield* view(d, id);
        }),
      checkout: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* workspace(params.id);
          const stripe = yield* on(d);
          const name = yield* account(d, id);
          const [subscription, seats] = yield* Effect.all([
            d.billing.subscription(id),
            d.billing.seatCount(id),
          ]).pipe(Effect.mapError(storeFailed));
          if (Option.isSome(subscription) && live(subscription.value)) {
            return yield* new BadGateway({ message: "already subscribed" });
          }
          const url = yield* stripeError(
            stripe.checkout({
              installationId: id,
              account: name,
              customer: Option.map(subscription, (s) => s.customer),
              seats: Math.max(seats, 1),
              trialDays: Option.isNone(subscription) ? Option.some(TRIAL_DAYS) : Option.none(),
            }),
          );
          yield* Effect.logInfo("checkout started").pipe(Effect.annotateLogs({ installation: id }));
          return { url };
        }),
      portal: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* workspace(params.id);
          const stripe = yield* on(d);
          const name = yield* account(d, id);
          const subscription = yield* d.billing.subscription(id).pipe(Effect.mapError(storeFailed));
          if (Option.isNone(subscription)) {
            return yield* new Conflict({ message: "Not subscribed yet." });
          }
          const url = yield* stripeError(stripe.portal(id, name, subscription.value.customer));
          return { url };
        }),
      freeSeat: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* workspace(params.id);
          yield* on(d);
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

/**
 * Stripe's webhook, `billing::webhook`: billing on, the signature, the JSON, then the
 * subscription it names as Stripe has it now, which it saves. An event of no subscription, or of
 * one that names no installation (another product's, on the shared account), changes nothing.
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
    // The Rust's `?` on Stripe's failure here: 500, so Stripe sends the event again.
    const found = yield* stripe
      .subscription(id.value)
      .pipe(Effect.mapError((e) => (e._tag === "StripeFailed" ? internal("Stripe")(e) : e)));
    if (Option.isNone(found.installationId)) {
      yield* Effect.logDebug("a subscription without an installation");
      return;
    }
    yield* d.billing
      .setSubscription(found.installationId.value, found.subscription)
      .pipe(Effect.mapError(storeFailed));
    yield* Effect.logInfo("subscription").pipe(
      Effect.annotateLogs({
        installation: found.installationId.value,
        status: found.subscription.status,
      }),
    );
  });

/** What the billing routes and Stripe's webhook run over. */
export const billingDeps = Effect.gen(function* () {
  return {
    billing: yield* Billing,
    workspaces: yield* Workspaces,
    stripe: yield* Stripe,
  } satisfies Deps;
});

export const BillingLive: Layer.Layer<BillingHandlers, never, Billing | Workspaces | Stripe> =
  Layer.effect(BillingHandlers, Effect.map(billingDeps, make));
