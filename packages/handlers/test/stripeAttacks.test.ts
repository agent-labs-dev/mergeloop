// The review of the Stripe slice's first round (`attack_01` to `attack_07`), each attack a test
// here, through the routes, the seat sync and the fake Stripe alone: at most one open checkout
// session a workspace and none beside a live subscription; a workspace that may subscribe can;
// the stored subscription the newest; one seat sync at a time, and none starved.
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
import { CONFIG, FakeStripe, PRICE } from "./fakeStripe.ts";
import { app, req, session, T0, T0_SECS, userToken } from "./support.ts";
import { passingTime } from "./walk.ts";

const COOKIE = { cookie: "mp_session=tok" };
const HOUR = 60 * 60_000;

type App = ReturnType<typeof app>;

/** Workspace 1, `acme`, its user signed in for two days, with `seats`. */
const workspace = (seats: ReadonlyArray<string> = ["ada"]) =>
  Effect.gen(function* () {
    // A GitHub token that outlasts the test: the owner rule asks GitHub with it.
    yield* session("tok", {
      checkedAt: T0 + 72 * HOUR,
      expiresAt: T0 + 72 * HOUR,
      github: userToken("ghu_tok", null),
    });
    yield* (yield* Workspaces).saveWorkspaces(
      [{ installationId: 1, account: "acme", accountType: "Organization", avatarUrl: "" }],
      T0,
    );
    for (const s of seats) yield* (yield* Billing).addSeat(1, s, T0);
  });

const checkout = (a: App) =>
  Effect.map(
    passingTime(a.fetch(req("POST", "/api/w/1/billing/checkout", { headers: COOKIE }))),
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

const nowMs = Effect.flatMap(
  Effect.clockWith((c) => Effect.succeed(c)),
  (c) => c.currentTimeMillis,
);

/** Every open session completed, as each tab's user would: the subscriptions that bill after. */
const completeAll = (a: App) =>
  Effect.map(nowMs, (now) => {
    for (const s of a.stripe.open(now)) a.stripe.complete(s.id, now);
    return a.stripe.billing().length;
  });

const urlOf = (text: string) => (JSON.parse(text) as { url: string }).url;

describe("attack_01: nothing forgotten on an answer that proves nothing", () => {
  it.effect("a 503 on a checkout sent again: still one session", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        const first = yield* checkout(a);
        expect(first[0]).toBe(200);
        // The clicks sent again meet Stripe failing where they reach it: the sessions' read.
        a.stripe.fail(
          (c) => c.method === "GET" && c.path === "/v1/checkout/sessions",
          { kind: "outage", status: 503 },
          3,
        );
        expect((yield* checkout(a))[0]).toBe(502);
        const again = yield* checkout(a);
        expect([again[0], again[1]]).toEqual([200, first[1]]);
        expect(a.stripe.open(T0).length).toBe(1);
        expect(yield* completeAll(a)).toBe(1);
      }),
    );
  });

  it.effect("two clicks at once, the first slow at Stripe: one session", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        a.stripe.fail(
          (c) => c.method === "POST" && c.path === "/v1/checkout/sessions",
          { kind: "slow", ms: 5_000 },
          1,
        );
        const both = yield* passingTime(
          Effect.all([checkout(a), checkout(a)], { concurrency: "unbounded" }),
        );
        expect(both.every(([s]) => s === 200 || s === 502)).toBe(true);
        yield* checkout(a);
        expect(a.stripe.open(T0).length).toBe(1);
        expect(yield* completeAll(a)).toBe(1);
      }),
    );
  });

  it.effect("a session completed before its webhook, then a 503: no second", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        yield* checkout(a);
        const [s] = a.stripe.open(T0);
        a.stripe.complete(s?.id ?? "", T0);
        // Stripe failing where the next click reaches it: the subscriptions' read.
        a.stripe.fail(
          (c) => c.method === "GET" && c.path === "/v1/subscriptions",
          { kind: "outage", status: 503 },
          3,
        );
        const failed = yield* checkout(a);
        expect(failed[0]).toBe(502);
        expect(failed[1]).toBe("Stripe failed while MergeLoop started a checkout.");
        expect(a.logs.some((l) => l.includes("503 Service Unavailable"))).toBe(true);
        expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
        expect(a.stripe.open(T0)).toEqual([]);
        expect(a.stripe.billing().length).toBe(1);
      }),
    );
  });

  it.effect("a 500 Stripe keeps under the key, then a checkout: one session", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        a.stripe.fail(
          (c) => c.method === "POST" && c.path === "/v1/checkout/sessions",
          { kind: "failsExecuted" },
          1,
        );
        yield* checkout(a);
        yield* checkout(a);
        expect(a.stripe.open(T0).length).toBeLessThanOrEqual(1);
        expect(yield* completeAll(a)).toBe(1);
      }),
    );
  });
});

describe("attack_02: a workspace that may subscribe can", () => {
  it.effect("canceled, then subscribing again with the same seats: a page that works", () => {
    const f = new FakeStripe();
    // A workspace that subscribed once already: each of its next checkouts is the same form.
    f.addSubscription({ id: "sub_old", status: "canceled", metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        yield* (yield* Billing).setSubscription(1, {
          customer: "cus_ws1",
          id: "sub_old",
          item: "si_sub_old",
          status: "canceled",
          quantity: 1,
          trialEnd: Option.none(),
        });
        yield* checkout(a);
        const [s] = f.open(T0);
        const sub = f.complete(s?.id ?? "", T0);
        yield* hook(a, sub.id);
        sub.status = "canceled";
        yield* hook(a, sub.id);
        const [status, text] = yield* checkout(a);
        expect(status).toBe(200);
        expect(f.open(T0).map((x) => x.url)).toEqual([urlOf(text)]);
      }),
    );
  });
});

describe("attack_03: a session a day old is still found", () => {
  it.effect("cut before Stripe, again after it a day on: one session at a day and a bit", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        const create = (c: { method: string; path: string }) =>
          c.method === "POST" && c.path === "/v1/checkout/sessions";
        a.stripe.fail(create, { kind: "cut", applied: false }, 1);
        yield* Effect.exit(checkout(a));
        yield* TestClock.adjust("22 hours");
        a.stripe.fail(create, { kind: "cut", applied: true }, 1);
        yield* Effect.exit(checkout(a));
        yield* TestClock.adjust("2 hours");
        yield* TestClock.adjust("1 minute");
        yield* checkout(a);
        const now = yield* nowMs;
        expect(a.stripe.open(now).length).toBe(1);
      }),
    );
  });
});

/** Workspace 1 stored as `sub_1` active, for one seat, with `seats` seats. */
const stored = (seats: ReadonlyArray<string>, quantity = 1) =>
  Effect.gen(function* () {
    const billing = yield* Billing;
    for (const s of seats) yield* billing.addSeat(1, s, T0);
    yield* billing.setSubscription(1, {
      customer: "cus_ws1",
      id: "sub_1",
      item: "si_sub_1",
      status: "active",
      quantity,
      trialEnd: Option.none(),
    });
  });

/** `f`'s layer, its requests that `pause` matches held until the gate opens. */
const gated = (f: FakeStripe, pause: (r: { method: string; url: string }) => boolean) => {
  let open!: () => void;
  const gate = new Promise<void>((r) => {
    open = r;
  });
  let hit!: () => void;
  const reached = new Promise<void>((r) => {
    hit = r;
  });
  const layer = Stripe.layer(CONFIG).pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((r) =>
          Effect.gen(function* () {
            if (pause(r)) {
              hit();
              yield* Effect.promise(() => gate);
            }
            return yield* f.client.execute(r);
          }),
        ),
      ),
    ),
  );
  return { layer, open, reached };
};

describe("attack_04: the stored subscription is the newest", () => {
  it.effect("a seat sync reading an old subscription does not undo a new one", () => {
    const f = new FakeStripe();
    f.addSubscription({
      id: "sub_1",
      status: "canceled",
      quantity: 1,
      metadata: { installation_id: "1" },
    });
    f.addSubscription({
      id: "sub_2",
      status: "active",
      quantity: 2,
      metadata: { installation_id: "1" },
    });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace([]);
        yield* stored(["ada", "bob"]);
        const g = gated(f, (r) => r.url.endsWith("/v1/subscriptions/sub_1"));
        const sync = yield* Effect.forkChild(Effect.provide(syncSeats, g.layer));
        yield* Effect.promise(() => g.reached);
        expect(yield* hook(a, "sub_2")).toBe(204);
        g.open();
        yield* Fiber.join(sync);
        const now = Option.getOrThrow(yield* (yield* Billing).subscription(1));
        expect([now.id, now.status]).toEqual(["sub_2", "active"]);
        expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
      }),
    );
  });

  it.effect("a late event of an old subscription does not undo a new one", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_old", status: "canceled", metadata: { installation_id: "1" } });
    f.addSubscription({
      id: "sub_live",
      status: "active",
      quantity: 2,
      metadata: { installation_id: "1" },
    });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        expect(yield* hook(a, "sub_live")).toBe(204);
        expect(yield* hook(a, "sub_old")).toBe(204);
        const now = Option.getOrThrow(yield* (yield* Billing).subscription(1));
        expect([now.id, now.status]).toEqual(["sub_live", "active"]);
        expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
        expect(f.billing("cus_ws1").length).toBe(1);
      }),
    );
  });
});

describe("attack_05: one seat sync at a time, none starved", () => {
  it.effect("a seat freed while the sync reads Stripe is not billed", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", quantity: 1, metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace([]);
        yield* stored(["ada", "bob"]);
        const g = gated(f, (r) => r.method === "GET");
        const sync = yield* Effect.forkChild(Effect.provide(syncSeats, g.layer));
        yield* Effect.promise(() => g.reached);
        yield* (yield* Billing).removeSeat(1, "bob");
        g.open();
        yield* Fiber.join(sync);
        expect([f.prorations, f.subscriptions.get("sub_1")?.quantity]).toEqual([[], 1]);
      }),
    );
  });

  it.effect("a run that lost its hold writes nothing, to Stripe or the store", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", quantity: 1, metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace([]);
        yield* stored(["ada", "bob"]);
        const real = yield* StripeLedger;
        let resume!: () => void;
        const gate = new Promise<void>((r) => {
          resume = r;
        });
        let held!: () => void;
        const reached = new Promise<void>((r) => {
          held = r;
        });
        // Run 1 takes the hold, then stalls 50 seconds; its seat change then stalls at Stripe.
        const slow = StripeLedger.of({
          ...real,
          holdSeatSync: (...args: Parameters<typeof real.holdSeatSync>) =>
            Effect.tap(real.holdSeatSync(...args), (ok) =>
              ok
                ? Effect.andThen(
                    Effect.sync(held),
                    Effect.promise(() => gate),
                  )
                : Effect.void,
            ),
        });
        const post = gated(f, (r) => r.method === "POST");
        const one = yield* Effect.forkChild(
          syncSeats.pipe(Effect.provide(post.layer), Effect.provideService(StripeLedger, slow)),
        );
        yield* Effect.promise(() => reached);
        yield* TestClock.adjust("50 seconds");
        resume();
        // Run 1 goes on: to its seat change at Stripe, or to its end if it stops first.
        yield* Effect.raceFirst(
          Effect.promise(() => post.reached),
          Effect.asVoid(Fiber.await(one)),
        );
        yield* (yield* Billing).addSeat(1, "cy", T0);
        yield* TestClock.adjust("6 seconds");
        // Run 2 holds now, and bills the three seats.
        yield* passingTime(Effect.provide(syncSeats, f.layer()));
        post.open();
        yield* Effect.exit(Fiber.join(one));
        yield* TestClock.adjust("1 minute");
        yield* passingTime(Effect.provide(syncSeats, f.layer()));
        expect(f.prorations).toEqual([{ sub: "sub_1", from: 1, to: 3 }]);
        expect(f.subscriptions.get("sub_1")?.quantity).toBe(3);
        const s = Option.getOrThrow(yield* (yield* Billing).subscription(1));
        expect(s.quantity).toBe(3);
      }),
    );
  });

  it.effect("one workspace Stripe refuses does not stop the rest", () => {
    const f = new FakeStripe();
    for (let i = 2; i <= 5; i++) {
      f.addSubscription({ id: `sub_${i}`, quantity: 1, metadata: { installation_id: String(i) } });
    }
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        const billing = yield* Billing;
        for (let i = 1; i <= 5; i++) {
          yield* billing.addSeat(i, "ada", T0);
          yield* billing.addSeat(i, "bob", T0);
          yield* billing.setSubscription(i, {
            customer: `cus_${i}`,
            id: `sub_${i}`,
            item: `si_sub_${i}`,
            status: "active",
            quantity: 1,
            trialEnd: Option.none(),
          });
        }
        for (let run = 0; run < 2; run++) {
          yield* Effect.exit(passingTime(Effect.provide(syncSeats, f.layer())));
          yield* TestClock.adjust("1 minute");
        }
        expect([2, 3, 4, 5].map((i) => f.subscriptions.get(`sub_${i}`)?.quantity)).toEqual([
          2, 2, 2, 2,
        ]);
      }),
    );
  });

  it.effect("ten workspaces skipped do not stop the eleventh", () => {
    const f = new FakeStripe();
    for (let i = 1; i <= 10; i++) {
      f.addSubscription({ id: `sub_${i}`, quantity: 1, metadata: { installation_id: "999" } });
    }
    f.addSubscription({ id: "sub_11", quantity: 1, metadata: { installation_id: "11" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        const billing = yield* Billing;
        for (let i = 1; i <= 11; i++) {
          yield* billing.addSeat(i, "ada", T0);
          yield* billing.addSeat(i, "bob", T0);
          yield* billing.setSubscription(i, {
            customer: `cus_${i}`,
            id: `sub_${i}`,
            item: `si_sub_${i}`,
            status: "active",
            quantity: 1,
            trialEnd: Option.none(),
          });
        }
        for (let run = 0; run < 2; run++) {
          yield* passingTime(Effect.provide(syncSeats, f.layer()));
          yield* TestClock.adjust("1 minute");
        }
        expect(f.subscriptions.get("sub_11")?.quantity).toBe(2);
      }),
    );
  });
});

describe("attack_06: checkouts that cannot both proceed, and another product's subscription", () => {
  it.effect("checkouts of different forms at once, some refused: no defect, one session", () =>
    Effect.gen(function* () {
      for (const refused of [0, 1, 2]) {
        const a = app();
        yield* a.run(
          Effect.gen(function* () {
            yield* workspace();
            const create = (c: { method: string; path: string }) =>
              c.method === "POST" && c.path === "/v1/checkout/sessions";
            a.stripe.fail(create, { kind: "outage", status: 402 }, refused);
            a.stripe.fail(create, { kind: "slow", ms: 1_000 }, 2);
            const fibers = [];
            for (let i = 0; i < 6; i++) {
              fibers.push(yield* Effect.forkChild(Effect.exit(checkout(a))));
              if (i % 2 === 0) yield* (yield* Billing).addSeat(1, `dev${i}`, T0);
              yield* Effect.yieldNow;
            }
            const exits = yield* passingTime(Effect.forEach(fibers, Fiber.join));
            for (const e of exits) {
              expect(e._tag).toBe("Success");
              if (e._tag === "Success") expect([200, 409, 502]).toContain(e.value[0]);
            }
            expect(a.stripe.open(T0).length).toBeLessThanOrEqual(1);
          }),
        );
      }
    }),
  );

  it.effect("another product's subscription naming workspace 1 changes nothing", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_live", status: "active", metadata: { installation_id: "1" } });
    f.addSubscription({
      id: "sub_other",
      status: "canceled",
      price: "price_other_product",
      metadata: { installation_id: "1" },
    });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        expect(yield* hook(a, "sub_live")).toBe(204);
        expect(yield* hook(a, "sub_other")).toBe(204);
        const now = Option.getOrThrow(yield* (yield* Billing).subscription(1));
        expect(now.id).toBe("sub_live");
        void PRICE;
      }),
    );
  });
});
