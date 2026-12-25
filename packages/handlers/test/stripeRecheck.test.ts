// The re-check of the Stripe slice's second round (`recheck_02` to `recheck_06`), each finding a
// test here, through the routes, the seat sync and the fake Stripe alone: one key for one
// checkout whatever each request met; a cursor past only what was asked; MergeLoop's by its
// product; no decision on a truncated list; the subscription that gives access kept; two that
// bill never silent; the portal for a customer checkout refuses; the store read again at the end.
import { describe, it } from "@effect/vitest";
import { Billing, StripeLedger, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { Stripe, syncSeats } from "../src/index.ts";
import { CONFIG, FakeStripe, PRODUCT } from "./fakeStripe.ts";
import { app, req, session, T0, T0_SECS } from "./support.ts";
import { passingTime } from "./walk.ts";

const COOKIE = { cookie: "mp_session=tok" };
const HOUR = 60 * 60_000;

type App = ReturnType<typeof app>;

const isCreate = (c: { method: string; path: string }) =>
  c.method === "POST" && c.path === "/v1/checkout/sessions";

/** Workspace `id`, its user signed in, with `seats`. */
const workspace = (id = 1, seats: ReadonlyArray<string> = ["ada"]) =>
  Effect.gen(function* () {
    if (id === 1) {
      yield* session("tok", {
        checkedAt: T0 + 72 * HOUR,
        expiresAt: T0 + 72 * HOUR,
        installations: [1, 2],
      });
    }
    yield* (yield* Workspaces).saveWorkspaces(
      [{ installationId: id, account: `acme${id}`, accountType: "Organization", avatarUrl: "" }],
      T0,
    );
    for (const s of seats) yield* (yield* Billing).addSeat(id, s, T0);
  });

const checkout = (a: App, id = 1) =>
  Effect.map(
    passingTime(a.fetch(req("POST", `/api/w/${id}/billing/checkout`, { headers: COOKIE }))),
    (r) => [r.status, r.text] as const,
  );

const hook = (a: App, id: string) => {
  const e = a.stripe.event(
    { type: "customer.subscription.updated", data: { object: { id } } },
    T0_SECS,
  );
  return Effect.map(
    passingTime(
      a.fetch(
        req("POST", "/webhooks/stripe", {
          headers: { "stripe-signature": e.signature },
          body: e.body,
        }),
      ),
    ),
    (r) => r.status,
  );
};

const view = (a: App, id = 1) =>
  Effect.map(
    a.fetch(req("GET", `/api/w/${id}/billing`, { headers: COOKIE })),
    (r) => JSON.parse(r.text) as { access: string; manageable: boolean },
  );

const stored = (id = 1) =>
  Effect.map(
    Effect.flatMap(Effect.service(Billing), (b) => b.subscription(id)),
    (s) => Option.map(s, (x) => `${x.id}/${x.status}`),
  );

describe("recheck_02 (N1): one checkout, one key, whatever each request met", () => {
  it.effect("a request that met 503s and one that did not make one session between them", () => {
    const f = new FakeStripe();
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        f.fail(isCreate, { kind: "outage", status: 503 }, 3);
        f.fail(isCreate, { kind: "slow", ms: 2_000 }, 1);
        const first = yield* Effect.forkChild(
          a.fetch(req("POST", "/api/w/1/billing/checkout", { headers: COOKIE })),
        );
        for (let i = 0; i < 4; i++) {
          yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 5)));
          yield* TestClock.adjust("500 millis");
        }
        const second = yield* Effect.forkChild(
          a.fetch(req("POST", "/api/w/1/billing/checkout", { headers: COOKIE })),
        );
        yield* passingTime(Effect.all([Fiber.join(first), Fiber.join(second)]));
        expect(f.open(T0).length).toBeLessThanOrEqual(1);
        expect(
          new Set(f.calls.filter(isCreate).map((c) => c.headers["idempotency-key"])).size,
        ).toBe(1);
      }),
    );
  });

  it.effect("a 500 Stripe saved and replays: every request moves to the same next key", () => {
    const f = new FakeStripe();
    f.fail(isCreate, { kind: "failsSaved" }, 1);
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        const one = yield* checkout(a);
        const two = yield* checkout(a);
        expect([one[0], two[0], one[1] === two[1]]).toEqual([200, 200, true]);
        expect(f.open(T0).length).toBe(1);
      }),
    );
  });

  it.effect("a 500 Stripe saved for the customer: one customer, made under the next key", () => {
    const f = new FakeStripe();
    f.fail((c) => c.method === "POST" && c.path === "/v1/customers", { kind: "failsSaved" }, 1);
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        expect((yield* checkout(a))[0]).toBe(200);
        const made = [...f.customers].filter(
          ([id]) => id !== "cus_ws1" && id !== "cus_planted0ws2",
        );
        expect(made.length).toBe(1);
        expect(f.open(T0).length).toBe(1);
      }),
    );
  });
});

/** `n` workspaces, each stored active for one seat with two seats, `sub_<i>` at Stripe. */
const due = (f: FakeStripe, n: number) =>
  Effect.gen(function* () {
    const billing = yield* Billing;
    for (let i = 1; i <= n; i++) {
      f.addSubscription({ id: `sub_${i}`, quantity: 1, metadata: { installation_id: String(i) } });
      yield* billing.addSeat(i, "ada", T0);
      yield* billing.addSeat(i, "bob", T0);
      yield* billing.setSubscription(i, {
        customer: "cus_ws1",
        id: `sub_${i}`,
        item: `si_sub_${i}`,
        status: "active",
        quantity: 1,
        trialEnd: Option.none(),
      });
    }
  });

describe("recheck_03 (N2): the cursor passes only what a run asked Stripe about", () => {
  it.effect("two workspaces that hang starve none: 25 due, all reached in four runs", () => {
    const f = new FakeStripe();
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* due(f, 25);
        f.fail(
          (c) => c.path === "/v1/subscriptions/sub_1" || c.path === "/v1/subscriptions/sub_2",
          { kind: "hang" },
          9999,
        );
        for (let run = 0; run < 4; run++) {
          yield* passingTime(Effect.provide(syncSeats, f.layer()));
          yield* TestClock.adjust("1 minute");
        }
        const left = Array.from({ length: 23 }, (_, i) => i + 3).filter(
          (i) => f.subscriptions.get(`sub_${i}`)?.quantity !== 2,
        );
        expect(left).toEqual([]);
        // A run that stops with workspaces due says how many.
        expect(a.logs.some((l) => l.includes("seats still due"))).toBe(true);
      }),
    );
  });
});

describe("recheck_04 (N3): MergeLoop's by its product, through a change of price", () => {
  it.effect("subscribers on the old price are still billed, ended, and refused a second", () => {
    const f = new FakeStripe();
    f.prices.set("price_v1", PRODUCT);
    f.prices.set("price_v2", PRODUCT);
    const v1 = f.addSubscription({
      id: "sub_v1",
      price: "price_v1",
      quantity: 1,
      metadata: { installation_id: "1" },
    });
    f.addSubscription({
      id: "sub_v1b",
      price: "price_v1",
      customer: "cus_planted0ws2",
      metadata: { installation_id: "2" },
    });
    const rotated = f.layer({ ...CONFIG, price: "price_v2" });
    const a = app({ stripeApi: f, stripe: rotated });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(1, ["ada", "bob"]);
        yield* hook(a, "sub_v1");
        expect(yield* stored()).toEqual(Option.some("sub_v1/active"));
        expect(yield* passingTime(Effect.provide(syncSeats, rotated))).toBe(1);
        expect(v1.quantity).toBe(2);
        v1.status = "canceled";
        yield* hook(a, "sub_v1");
        expect((yield* view(a)).access).toBe("ended");
        // Workspace 2, active on the old price, its webhook not yet come (its customer recorded
        // when it checked out): no second.
        yield* workspace(2);
        yield* (yield* StripeLedger).recordCustomer(2, "cus_planted0ws2");
        expect(yield* checkout(a, 2)).toEqual([502, "already subscribed"]);
        expect(f.calls.filter(isCreate)).toEqual([]);
      }),
    );
  });
});

describe("recheck_05 (N4): no decision on a truncated list", () => {
  it.effect("an active subscription behind a hundred newer ended ones is seen", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_active_first", metadata: { installation_id: "1" } });
    for (let i = 0; i < 101; i++) {
      f.addSubscription({
        id: `sub_old_${i}`,
        status: "canceled",
        metadata: { installation_id: "1" },
      });
    }
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        yield* (yield* Billing).setSubscription(1, {
          customer: "cus_ws1",
          id: "sub_old_0",
          item: "si",
          status: "canceled",
          quantity: 1,
          trialEnd: Option.none(),
        });
        expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
        expect(f.open(T0)).toEqual([]);
      }),
    );
  });

  it.effect("an open session behind three newer ended ones is found", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        expect((yield* checkout(a))[0]).toBe(200);
        const [open] = a.stripe.open(T0);
        // Three newer sessions of the customer's, each ended, made elsewhere.
        for (const status of ["expired", "complete", "expired"] as const) {
          a.stripe.addSession(open?.customer ?? "", status, T0);
        }
        yield* (yield* Billing).addSeat(1, "bob", T0);
        expect((yield* checkout(a))[0]).toBe(200);
        expect(a.stripe.open(T0).length).toBe(1);
      }),
    );
  });
});

describe("recheck_06 (N5, N6, N9): the workspace's subscription, and none silent", () => {
  for (const status of ["incomplete", "unpaid", "paused"]) {
    it.effect(`an earlier active one kept over a later ${status} one`, () => {
      const f = new FakeStripe();
      f.addSubscription({ id: "sub_active", created: 100, metadata: { installation_id: "1" } });
      f.addSubscription({
        id: `sub_${status}`,
        status,
        created: 200,
        metadata: { installation_id: "1" },
      });
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace();
          yield* hook(a, "sub_active");
          yield* hook(a, `sub_${status}`);
          expect(yield* stored()).toEqual(Option.some("sub_active/active"));
          expect((yield* view(a)).access).toBe("subscribed");
        }),
      );
    });
  }

  it.effect("two that bill: an error naming the installation and both, at each sight", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_a", created: 100, metadata: { installation_id: "1" } });
    f.addSubscription({ id: "sub_b", created: 200, metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        const named = () =>
          a.logs.filter(
            (l) =>
              l.includes("level=ERROR") &&
              l.includes("installation=1") &&
              l.includes("sub_a") &&
              l.includes("sub_b"),
          ).length;
        // The checkout sees both at Stripe before any webhook: refused, and said.
        yield* (yield* Billing).setSubscription(1, {
          customer: "cus_ws1",
          id: "sub_gone",
          item: "si",
          status: "canceled",
          quantity: 1,
          trialEnd: Option.none(),
        });
        expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
        expect(named()).toBe(1);
        // The webhook sees the stored one and the event's: said again, each time.
        yield* hook(a, "sub_a");
        yield* hook(a, "sub_b");
        expect(named()).toBe(2);
        yield* hook(a, "sub_a");
        expect(named()).toBe(3);
      }),
    );
  });

  it.effect("a customer refused a checkout is not refused the portal", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        yield* checkout(a);
        const [s] = a.stripe.open(T0);
        const sub = a.stripe.complete(s?.id ?? "", T0);
        sub.status = "incomplete";
        // No webhook yet: nothing stored.
        expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
        const portal = yield* passingTime(
          a.fetch(req("POST", "/api/w/1/billing/portal", { headers: COOKIE })),
        );
        expect(portal.status).toBe(200);
        expect((yield* view(a)).manageable).toBe(true);
      }),
    );
  });

  it.effect(
    "a subscription stored while the checkout ran: its session goes, and it says so",
    () => {
      const f = new FakeStripe();
      // As the session is made, a webhook of the Rust's Checkout stores a live subscription.
      let store: ((s: string) => Effect.Effect<void>) | undefined;
      const racing = () =>
        Stripe.layer(CONFIG).pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((r) =>
                Effect.gen(function* () {
                  if (r.method === "POST" && new URL(r.url).pathname === "/v1/checkout/sessions") {
                    if (store !== undefined) yield* store("sub_rust");
                  }
                  return yield* f.client.execute(r);
                }),
              ),
            ),
          ),
        );
      const a = app({ stripeApi: f, stripeWith: racing });
      return a.run(
        Effect.gen(function* () {
          yield* workspace();
          const billing = yield* Billing;
          store = (id) =>
            Effect.orDie(
              billing.setSubscription(1, {
                customer: "cus_rust",
                id,
                item: "si",
                status: "active",
                quantity: 1,
                trialEnd: Option.none(),
              }),
            );
          expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
          expect(f.open(T0)).toEqual([]);
        }),
      );
    },
  );
});
