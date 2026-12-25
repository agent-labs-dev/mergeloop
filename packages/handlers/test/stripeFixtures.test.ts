// The second round's wrong billing, each rejected: by the walk, a refusal sent again; by the
// suite's scenarios, each wrong in one rule this round set: whether a customer's subscription
// bills taken from the store; the webhook saving what it reads over a newer subscription; the
// seat sync's hold let go before Stripe is called. Each scenario runs right first, then wrong.
import { describe, it } from "@effect/vitest";
import { Billing, StripeLedger, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { expect } from "vitest";
import { Stripe, syncSeats } from "../src/index.ts";
import { CONFIG, FakeStripe } from "./fakeStripe.ts";
import {
  releasesTheHoldEarly,
  retriesRefusals,
  storesWhatItReads,
  trustsTheStore,
} from "./fixtures/stripePorts.ts";
import { type AppOptions, app, req, session, T0, T0_SECS } from "./support.ts";
import { breaches, passingTime, walkIn } from "./walk.ts";

const COOKIE = { cookie: "mp_session=tok" };

const workspace = Effect.gen(function* () {
  yield* session("tok");
  yield* (yield* Workspaces).saveWorkspaces(
    [{ installationId: 1, account: "acme", accountType: "Organization", avatarUrl: "" }],
    T0,
  );
  yield* (yield* Billing).addSeat(1, "ada", T0);
});

const checkout = (a: ReturnType<typeof app>) =>
  Effect.map(
    passingTime(a.fetch(req("POST", "/api/w/1/billing/checkout", { headers: COOKIE }))),
    (r) => [r.status, r.text] as const,
  );

describe("the walk, with a refusal sent again", () => {
  it.effect("rejects it: a refusal costs what it costs", () =>
    Effect.gen(function* () {
      const { steps } = yield* walkIn({ stripeWith: retriesRefusals });
      const found = breaches(steps);
      expect(found.some((b) => b.startsWith("billing.checkout/refused as user: refused as"))).toBe(
        true,
      );
      expect(found.filter((b) => !b.startsWith("billing.checkout/refused"))).toEqual([]);
    }),
  );
});

/** A session completed whose webhook is late, then a checkout: what it answers. */
const lateWebhook = (options: AppOptions) => {
  const a = app(options);
  return a.run(
    Effect.gen(function* () {
      yield* workspace;
      yield* checkout(a);
      const [s] = a.stripe.open(T0);
      a.stripe.complete(s?.id ?? "", T0);
      return [yield* checkout(a), a.stripe.open(T0).length] as const;
    }),
  );
};

/** A late event of an old subscription after a new one's: the one stored. */
const lateEvent = (options: Omit<AppOptions, "stripeApi">) => {
  const f = new FakeStripe();
  f.addSubscription({ id: "sub_old", status: "canceled", metadata: { installation_id: "1" } });
  f.addSubscription({ id: "sub_live", status: "active", metadata: { installation_id: "1" } });
  const a = app({ ...options, stripeApi: f });
  const hook = (id: string) => {
    const e = f.event({ type: "customer.subscription.updated", data: { object: { id } } }, T0_SECS);
    return passingTime(
      a.fetch(
        req("POST", "/webhooks/stripe", {
          headers: { "stripe-signature": e.signature },
          body: e.body,
        }),
      ),
    );
  };
  return a.run(
    Effect.gen(function* () {
      yield* hook("sub_live");
      yield* hook("sub_old");
      return Option.map(yield* (yield* Billing).subscription(1), (s) => s.id);
    }),
  );
};

/** A seat sync, each of its calls to Stripe told whether the run held the sync then. */
const heldThrough = (ledger?: typeof releasesTheHoldEarly) => {
  const f = new FakeStripe();
  f.addSubscription({ id: "sub_1", quantity: 1, metadata: { installation_id: "1" } });
  const a = app({ stripeApi: f });
  return a.run(
    Effect.gen(function* () {
      const billing = yield* Billing;
      yield* billing.addSeat(1, "ada", T0);
      yield* billing.addSeat(1, "bob", T0);
      yield* billing.setSubscription(1, {
        customer: "cus_ws1",
        id: "sub_1",
        item: "si_sub_1",
        status: "active",
        quantity: 1,
        trialEnd: Option.none(),
      });
      const sql = yield* SqlClient.SqlClient;
      const seen: Array<boolean> = [];
      const watched = Stripe.layer(CONFIG).pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((r) =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                const rows = yield* Effect.orDie(
                  sql<{ holder: string; held_until: number }>`SELECT holder, held_until
                    FROM seat_sync_runs WHERE id = 1`,
                );
                seen.push(
                  rows[0] !== undefined && rows[0].holder !== "" && rows[0].held_until > now,
                );
                return yield* f.client.execute(r);
              }),
            ),
          ),
        ),
      );
      const real = yield* StripeLedger;
      yield* passingTime(
        syncSeats.pipe(
          Effect.provide(watched),
          Effect.provideService(StripeLedger, ledger === undefined ? real : ledger(real)),
        ),
      );
      return seen;
    }),
  );
};

describe("the suite, with one rule of the second round wrong", () => {
  it.effect("rejects a checkout that takes from the store whether a subscription bills", () =>
    Effect.gen(function* () {
      expect(yield* lateWebhook({})).toEqual([[502, "already subscribed"], 0]);
      const [answer, open] = yield* lateWebhook({ stripeWith: trustsTheStore });
      expect([answer[0], open]).toEqual([200, 1]);
    }),
  );

  it.effect("rejects a webhook that saves what it reads over a newer subscription", () =>
    Effect.gen(function* () {
      expect(yield* lateEvent({})).toEqual(Option.some("sub_live"));
      expect(yield* lateEvent({ ports: { webhooks: storesWhatItReads } })).toEqual(
        Option.some("sub_old"),
      );
    }),
  );

  it.effect("rejects a seat sync that lets its hold go before Stripe is called", () =>
    Effect.gen(function* () {
      expect(yield* heldThrough()).toEqual([true, true, true]);
      expect((yield* heldThrough(releasesTheHoldEarly)).every((h) => h)).toBe(false);
    }),
  );
});
