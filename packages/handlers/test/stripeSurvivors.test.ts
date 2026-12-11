// The re-check's surviving mutants (R01 to R48), each given the test it asked for: what a list,
// a session, a customer or a subscription read out of Stripe's answer must be; which of two
// subscriptions is kept when they tie; what a checkout refuses; and the seat sync's cursor, hold
// and release.
import { describe, it } from "@effect/vitest";
import { Billing, StripeLedger, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { expect } from "vitest";
import { SEAT_SYNC_RELEASE_MS, Stripe, syncSeats, withBudget } from "../src/index.ts";
import { make } from "../src/Stripe.ts";
import { listOf, parseValue } from "../src/StripeWire.ts";
import { CONFIG, FakeStripe } from "./fakeStripe.ts";
import { app, req, session, T0, T0_SECS, userToken } from "./support.ts";
import { passingTime } from "./walk.ts";

const COOKIE = { cookie: "mp_session=tok" };
const HOUR = 60 * 60_000;

type App = ReturnType<typeof app>;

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

/** Workspace 1 stored as `id`, `status`, for `quantity`. */
const storedAs = (
  id: string,
  status = "canceled",
  more: { item?: string; customer?: string } = {},
) =>
  Effect.flatMap(Effect.service(Billing), (b) =>
    b.setSubscription(1, {
      customer: more.customer ?? "cus_ws1",
      id,
      item: more.item ?? `si_${id}`,
      status,
      quantity: 1,
      trialEnd: Option.none(),
    }),
  );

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

const stored = Effect.map(
  Effect.flatMap(Effect.service(Billing), (b) => b.subscription(1)),
  Option.map((s) => s.id),
);

/** The Stripe API over `f`, a call within a budget of ten. */
const api = (f: FakeStripe) => make(CONFIG, f.client);
const within = <A, E>(self: Effect.Effect<A, E>) =>
  Effect.result(self.pipe(withBudget(10, 60_000)));

describe("what is read out of Stripe's answers", () => {
  it.effect("R01: a customer's subscription behind a newer one is seen", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_live", metadata: { installation_id: "1" } });
    f.addSubscription({ id: "sub_newer", status: "canceled", metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        yield* storedAs("sub_newer");
        expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
      }),
    );
  });

  it.effect("R03, R04: a customer is escaped in each list's query", () =>
    Effect.gen(function* () {
      const f = new FakeStripe();
      const s = api(f);
      yield* within(s.subscriptionsOf("cus_a&b=c"));
      yield* within(s.openSessionsOf("cus_a&b=c"));
      yield* within(s.newestSessionOf("cus_a&b=c"));
      expect(f.calls.map((c) => c.query.get("customer"))).toEqual([
        "cus_a&b=c",
        "cus_a&b=c",
        "cus_a&b=c",
      ]);
    }),
  );

  it.effect("R05: a customer Stripe answered without an id is a failure", () =>
    Effect.gen(function* () {
      const f = new FakeStripe().fail(() => true, { kind: "answer", status: 200, body: {} }, 1);
      const r = yield* within(api(f).createCustomer(1, 0));
      expect(Result.isFailure(r) && r.failure.message).toBe("customer id");
    }),
  );

  it.effect(
    "R06, R07, R11: when Stripe made it, read as none past what a number holds, absent, or below zero",
    () =>
      Effect.gen(function* () {
        const f = new FakeStripe();
        const s = api(f);
        const at = (created: unknown) => {
          f.fail(
            (c) => c.path === "/v1/subscriptions/sub_x",
            {
              kind: "answer",
              status: 200,
              body: {
                id: "sub_x",
                customer: "cus_ws1",
                status: "active",
                items: {
                  data: [
                    {
                      id: "si",
                      quantity: 1,
                      price: { id: "price_seat", product: "prod_mergeloop" },
                    },
                  ],
                },
                metadata: { installation_id: "1" },
                ...(created === undefined ? {} : { created }),
              },
            },
            1,
          );
          return Effect.map(within(s.subscription("sub_x")), (r) =>
            Result.isSuccess(r) ? r.success.created : "failed",
          );
        };
        expect([
          yield* at(1_800_000_000),
          yield* at(Number.MAX_SAFE_INTEGER),
          yield* at(undefined),
          yield* at(0),
          yield* at(-5),
        ]).toEqual([1_800_000_000, 0, 0, 0, 0]);
      }),
  );

  it.effect("R08, R18: a session listed without an id is a failure", () =>
    Effect.gen(function* () {
      const f = new FakeStripe();
      f.fail(() => true, { kind: "answer", status: 200, body: { data: [{}], has_more: false } }, 2);
      const s = api(f);
      const open = yield* within(s.openSessionsOf("cus_ws1"));
      const newest = yield* within(s.newestSessionOf("cus_ws1"));
      expect([
        Result.isFailure(open) && open.failure.message,
        Result.isFailure(newest) && newest.failure.message,
      ]).toEqual(["session id", "session id"]);
    }),
  );

  it.effect("R19: a session listed as open that is not is no open session", () =>
    Effect.gen(function* () {
      const f = new FakeStripe();
      f.fail(
        () => true,
        {
          kind: "answer",
          status: 200,
          body: { data: [{ id: "cs_x", status: "expired", url: null }], has_more: false },
        },
        1,
      );
      const r = yield* within(api(f).openSessionsOf("cus_ws1"));
      expect(Result.isSuccess(r) && r.success).toEqual([]);
    }),
  );

  it("R21: a list without its data is empty", () => {
    expect(listOf(parseValue("{}") ?? null)).toEqual([]);
    expect(listOf(parseValue('{"data":7}') ?? null)).toEqual([]);
  });
});

describe("what a checkout refuses, and which subscription is kept", () => {
  for (const status of ["incomplete", "unpaid", "paused"]) {
    it.effect(`R26: a subscription ${status} refuses a new checkout`, () => {
      const f = new FakeStripe();
      f.addSubscription({ id: "sub_1", status, metadata: { installation_id: "1" } });
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace();
          yield* storedAs("sub_1", status);
          expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
          expect(f.sessions.size).toBe(0);
        }),
      );
    });
  }

  it.effect("R27: of two made in the same second, the greater id, in either order", () =>
    Effect.gen(function* () {
      for (const order of [
        ["sub_a", "sub_b"],
        ["sub_b", "sub_a"],
      ]) {
        const f = new FakeStripe();
        f.addSubscription({ id: "sub_a", created: 100, metadata: { installation_id: "1" } });
        f.addSubscription({ id: "sub_b", created: 100, metadata: { installation_id: "1" } });
        const a = app({ stripeApi: f });
        const kept = yield* a.run(
          Effect.gen(function* () {
            for (const id of order) yield* hook(a, id);
            return yield* stored;
          }),
        );
        expect([order, kept]).toEqual([order, Option.some("sub_b")]);
      }
    }),
  );

  it.effect("R29: a session's form mark is 32 hex digits", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        yield* checkout(a);
        const [s] = a.stripe.open(T0);
        expect(s?.form.get("metadata[mergeloop_form]")).toMatch(/^[0-9a-f]{32}$/);
      }),
    );
  });

  it.effect("R30: an expiry Stripe says to send again is no session ended", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace();
        expect((yield* checkout(a))[0]).toBe(200);
        yield* (yield* Billing).addSeat(1, "bob", T0);
        a.stripe.fail(
          (c) => c.path.endsWith("/expire"),
          { kind: "outage", status: 400, shouldRetry: "true" },
          9,
        );
        expect((yield* checkout(a))[0]).toBe(502);
        expect(a.stripe.open(T0).length).toBe(1);
      }),
    );
  });

  it.effect("R35: a stored subscription Stripe failed to read, though 404, keeps it: 500", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* storedAs("sub_stored", "active");
        f.fail(
          (c) => c.path === "/v1/subscriptions/sub_stored",
          { kind: "outage", status: 404, shouldRetry: "true" },
          9,
        );
        expect(yield* hook(a, "sub_1")).toBe(500);
        expect(yield* stored).toEqual(Option.some("sub_stored"));
      }),
    );
  });

  it.effect("R36: another subscription of the same fields is still another, and written", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_y", item: "si_same", metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        // Stored: a subscription Stripe has none of, its fields `sub_y`'s but its id.
        yield* (yield* Billing).setSubscription(1, {
          customer: "cus_ws1",
          id: "sub_gone",
          item: "si_same",
          status: "active",
          quantity: 1,
          trialEnd: Option.none(),
        });
        expect(yield* hook(a, "sub_y")).toBe(204);
        expect(yield* stored).toEqual(Option.some("sub_y"));
      }),
    );
  });

  for (const [field, change] of [
    ["customer", { customer: "cus_other" }],
    ["item", { item: "si_old" }],
  ] as const) {
    it.effect(`R37, R38: a stored subscription whose ${field} Stripe changed is written`, () => {
      const f = new FakeStripe();
      f.addSubscription({ id: "sub_1", metadata: { installation_id: "1" } });
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* storedAs("sub_1", "active", change);
          expect(yield* hook(a, "sub_1")).toBe(204);
          const now = Option.getOrThrow(yield* (yield* Billing).subscription(1));
          expect([now.customer, now.item]).toEqual(["cus_ws1", "si_sub_1"]);
        }),
      );
    });
  }
});

/** Workspaces 1 and 2, each stored active for one seat with two seats. */
const twoDue = (f: FakeStripe) =>
  Effect.gen(function* () {
    const billing = yield* Billing;
    for (const i of [1, 2]) {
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

describe("the seat sync's cursor, hold and release", () => {
  it.effect("R39: a run whose hold another took asks Stripe of no workspace after", () => {
    const f = new FakeStripe();
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* twoDue(f);
        const sql = yield* SqlClient.SqlClient;
        let stolen = false;
        const stealing = Stripe.layer(CONFIG).pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((r) =>
                Effect.gen(function* () {
                  if (!stolen && r.url.endsWith("/v1/subscriptions/sub_1")) {
                    stolen = true;
                    const now = yield* Clock.currentTimeMillis;
                    yield* Effect.orDie(
                      sql`UPDATE seat_sync_runs SET holder = 'other', held_until = ${now + 60_000}
                        WHERE id = 1`,
                    );
                  }
                  return yield* f.client.execute(r);
                }),
              ),
            ),
          ),
        );
        yield* passingTime(Effect.provide(syncSeats, stealing));
        expect(f.calls.some((c) => c.path.endsWith("/sub_2"))).toBe(false);
      }),
    );
  });

  it.effect("R40: a run starts after the installation the last got past, the first too", () => {
    const f = new FakeStripe();
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* twoDue(f);
        const ledger = yield* StripeLedger;
        yield* ledger.holdSeatSync("before", T0, T0 + 1);
        yield* ledger.advanceSeatSync({ holder: "before", now: T0 }, 1);
        yield* ledger.releaseSeatSync("before");
        yield* passingTime(Effect.provide(syncSeats, f.layer()));
        expect(
          f.calls.filter((c) => c.path.startsWith("/v1/subscriptions/")).map((c) => c.path)[0],
        ).toBe("/v1/subscriptions/sub_2");
      }),
    );
  });

  it.effect("R43: a release that hangs holds the run no longer than its bound", () => {
    const f = new FakeStripe();
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* twoDue(f);
        const real = yield* StripeLedger;
        const hanging = StripeLedger.of({ ...real, releaseSeatSync: () => Effect.never });
        const from = yield* Clock.currentTimeMillis;
        // The run ends, the clock moved a second at a time while it ran: no more than the bound.
        yield* passingTime(
          syncSeats.pipe(Effect.provide(f.layer()), Effect.provideService(StripeLedger, hanging)),
        );
        const waited = (yield* Clock.currentTimeMillis) - from;
        expect(waited).toBeGreaterThanOrEqual(SEAT_SYNC_RELEASE_MS);
        expect(waited).toBeLessThanOrEqual(SEAT_SYNC_RELEASE_MS + 1_000);
      }),
    );
  });
});
