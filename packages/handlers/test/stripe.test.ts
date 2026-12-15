// The properties of `src/Stripe.ts`, 2 to 9, through the routes as the Worker runs them, over the
// fake Stripe (`fakeStripe.ts`); 1, and 2 against the Rust's own `verify`, are `stripeRust.test.ts`'s.
import { describe, it } from "@effect/vitest";
import { Billing, StripeLedger, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";
import { openSession } from "../src/billing.ts";
import {
  ATTEMPTS,
  CHECKOUT_CALLS,
  CHECKOUT_MS,
  CHECKOUT_STRIPE_CALLS,
  Stripe,
  type StripeConfig,
  SYNC_CALLS,
  SYNC_HOLD_MS,
  SYNC_MS,
  stripeConfig,
  syncSeats,
  WEBHOOK_CALLS,
  WEBHOOK_MS,
} from "../src/index.ts";
import { make } from "../src/Stripe.ts";
import { scrub, send, withBudget } from "../src/StripeHttp.ts";
import { at, parseValue, subscriptionPath, verifySignature } from "../src/StripeWire.ts";
import { CONFIG, FakeStripe, KEY, type Sub, WEBHOOK_SECRET } from "./fakeStripe.ts";
import { type AppOptions, app, req, session, T0, T0_SECS, toolCall, userToken } from "./support.ts";
import { passingTime, sleptTime } from "./walk.ts";

const COOKIE = { cookie: "mp_session=tok" };
const DAY = 24 * 60 * 60_000;

type App = ReturnType<typeof app>;

/** Workspace 1, `acme`, with `seats`, and a stored subscription if `sub` is given. */
const workspace = (
  seats: ReadonlyArray<string>,
  sub?: { readonly status: string; readonly id?: string; readonly quantity?: number },
) =>
  Effect.gen(function* () {
    // A GitHub token that outlasts the test: the owner rule asks GitHub with it.
    yield* session("tok", {
      checkedAt: T0 + 3 * DAY,
      expiresAt: T0 + 3 * DAY,
      github: userToken("ghu_tok", null),
    });
    yield* (yield* Workspaces).saveWorkspaces(
      [{ installationId: 1, account: "acme", accountType: "Organization", avatarUrl: "" }],
      T0,
    );
    const billing = yield* Billing;
    for (const s of seats) yield* billing.addSeat(1, s, T0);
    if (sub !== undefined) {
      yield* billing.setSubscription(1, {
        customer: "cus_ws1",
        id: sub.id ?? "sub_1",
        item: `si_${sub.id ?? "sub_1"}`,
        status: sub.status,
        quantity: sub.quantity ?? 1,
        trialEnd: Option.none(),
      });
    }
  });

/** How a request's waits pass: a second at a time (`passingTime`), or as it sleeps (`sleptTime`). */
type Passing = typeof passingTime;

const post = (a: App, path: string, passing: Passing = passingTime) =>
  Effect.map(
    passing(a.fetch(req("POST", path, { headers: COOKIE }))),
    (r) => [r.status, r.text] as const,
  );

const checkout = (a: App, passing?: Passing) => post(a, "/api/w/1/billing/checkout", passing);

/** An event Stripe signed, delivered. */
const hook = (a: App, payload: unknown, passing: Passing = passingTime) => {
  const e = a.stripe.event(payload, T0_SECS);
  return Effect.map(
    passing(
      a.fetch(
        req("POST", "/webhooks/stripe", {
          headers: { "stripe-signature": e.signature },
          body: e.body,
        }),
      ),
    ),
    (r) => [r.status, r.text] as const,
  );
};

const updated = (id: string) => ({
  type: "customer.subscription.updated",
  data: { object: { id, status: "canceled" } },
});

const urlOf = (text: string) => (JSON.parse(text) as { url: string }).url;

/** Workspace 1's open sessions at Stripe. */
const openOf1 = (a: App, at = T0) =>
  a.stripe.open(at).filter((s) => s.form.get("client_reference_id") === "1");

describe("2. the webhook's signature", () => {
  it.effect("is checked on the body's bytes before they are read, with no call out", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        // Not JSON, and not signed: refused for its signature, not its JSON.
        const bad = yield* a.fetch(
          req("POST", "/webhooks/stripe", {
            headers: { "stripe-signature": `t=${T0_SECS},v1=${"ab".repeat(32)}` },
            body: "{not json",
          }),
        );
        expect([bad.status, bad.text]).toEqual([401, "bad signature"]);
        // Signed as sent, its whitespace too: taken, then read.
        const raw = '{ "type" : "invoice.paid" ,"data":{"object":{"id":"in_1"}} }';
        const e = a.stripe.signed(raw, T0_SECS);
        const sendRaw = (body: string) =>
          a.fetch(
            req("POST", "/webhooks/stripe", { headers: { "stripe-signature": e.signature }, body }),
          );
        expect((yield* sendRaw(raw)).status).toBe(204);
        // The same JSON, its bytes re-serialized: no longer what was signed.
        expect((yield* sendRaw(JSON.stringify(JSON.parse(raw)))).status).toBe(401);
        expect(a.stripe.calls).toEqual([]);
      }),
    );
  });

  it("each signature is checked by the platform's own `crypto.subtle.verify`, none compared here", async () => {
    const verify = vi.spyOn(crypto.subtle, "verify");
    const sign = vi.spyOn(crypto.subtle, "sign");
    try {
      const body = new TextEncoder().encode('{"type":"invoice.paid"}');
      const f = new FakeStripe();
      const good = f.signed('{"type":"invoice.paid"}', T0_SECS).signature;
      const v1 = good.split("v1=")[1] ?? "";
      const header = `t=${T0_SECS},v1=${"00".repeat(32)},v1=${v1},v1=${"ab".repeat(32)}`;
      expect(await verifySignature(WEBHOOK_SECRET, header, body, BigInt(T0_SECS))).toBe(true);
      // Every candidate, the one after the match too; no MAC made for a comparison of ours.
      expect([verify.mock.calls.length, sign.mock.calls.length]).toEqual([3, 0]);
      expect(verify.mock.calls.every((c) => (c[0] as string) === "HMAC")).toBe(true);
    } finally {
      verify.mockRestore();
      sign.mockRestore();
    }
  });

  it.effect(
    "a header sent twice reads as one, joined: a valid signature, recent, still needed",
    () => {
      const a = app();
      return a.run(
        Effect.gen(function* () {
          const body = JSON.stringify({ type: "invoice.paid", data: { object: {} } });
          const good = a.stripe.signed(body, T0_SECS).signature;
          const v1 = good.split(",")[1] ?? "";
          const sent = (headers: ReadonlyArray<string>) => {
            const h = new Headers();
            for (const v of headers) h.append("stripe-signature", v);
            return Effect.map(
              a.fetch(
                new Request("http://localhost:8080/webhooks/stripe", {
                  method: "POST",
                  headers: h,
                  body,
                }),
              ),
              (r) => r.status,
            );
          };
          // Joined as `, `: the Rust reads the first alone; here every part is read, and a part
          // with a space before its key is none. So a second `t` refuses here what the Rust
          // takes, and a time in the second header passes here what the Rust refuses: either way
          // only with a valid signature over the body, recent by its time.
          expect(yield* sent([good, ",t=1"])).toBe(401);
          expect(yield* sent([v1, `,t=${T0_SECS}`])).toBe(204);
          expect(yield* sent([`v1=${"00".repeat(32)}`, `,t=${T0_SECS}`])).toBe(401);
          expect(yield* sent([v1, ",t=1"])).toBe(401);
        }),
      );
    },
  );

  it.effect("a signature more than five minutes off, either way, is refused", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const body = JSON.stringify({ type: "invoice.paid", data: { object: {} } });
        const at = (t: number) =>
          Effect.map(
            a.fetch(
              req("POST", "/webhooks/stripe", {
                headers: { "stripe-signature": a.stripe.signed(body, t).signature },
                body,
              }),
            ),
            (r) => r.status,
          );
        expect([
          yield* at(T0_SECS - 300),
          yield* at(T0_SECS + 300),
          yield* at(T0_SECS - 301),
          yield* at(T0_SECS + 301),
        ]).toEqual([204, 204, 401, 401]);
        // Signed with another secret.
        const other = a.stripe.signed(body, T0_SECS, "whsec_other");
        const res = yield* a.fetch(
          req("POST", "/webhooks/stripe", {
            headers: { "stripe-signature": other.signature },
            body,
          }),
        );
        expect(res.status).toBe(401);
      }),
    );
  });
});

describe("3. the secrets never leave", () => {
  it.effect(
    "not in an answer, a tool's result or a log line, even where Stripe echoes them",
    () => {
      const echo = `Invalid API Key provided: ${KEY}; webhook ${WEBHOOK_SECRET}`;
      const f = new FakeStripe();
      f.addSubscription({ id: "sub_1", status: "canceled", metadata: { installation_id: "1" } });
      for (const status of [400, 500]) {
        f.fail(
          (c) => c.path.startsWith("/v1/checkout"),
          { kind: "outage", status, message: echo },
          1,
        );
      }
      f.fail(
        (c) => c.path.startsWith("/v1/billing_portal"),
        { kind: "outage", status: 401, message: echo },
        99,
      );
      f.fail(
        (c) => c.path.startsWith("/v1/subscriptions/"),
        { kind: "outage", status: 503, message: echo },
        99,
      );
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada"], { status: "canceled" });
          const seen: Array<string> = [];
          for (let i = 0; i < 2; i++) seen.push((yield* checkout(a))[1]);
          seen.push((yield* post(a, "/api/w/1/billing/portal"))[1]);
          seen.push((yield* hook(a, updated("sub_1")))[1]);
          const tool = yield* a.fetch(toolCall("open_billing_portal", { workspace: 1 }, "tok"));
          seen.push(tool.text);
          const sync = yield* Effect.result(passingTime(Effect.provide(syncSeats, f.layer())));
          seen.push(Result.isFailure(sync) ? String(sync.failure) : "");
          // Stripe's words go to the log alone, the secrets struck out of them there too.
          expect(seen[0]).toBe("Stripe failed while MergeLoop started a checkout.");
          expect(
            a.logs.some((l) =>
              l.includes(
                "/v1/checkout/sessions: Stripe answered 400 Bad Request: Invalid API Key provided: [REDACTED]; webhook [REDACTED]",
              ),
            ),
          ).toBe(true);
          const everything = [...seen, ...a.logs].join("\n");
          expect(everything.includes(KEY)).toBe(false);
          expect(everything.includes(WEBHOOK_SECRET)).toBe(false);
          // And the key went only in the header Stripe reads it from.
          expect(f.calls.every((c) => c.headers.authorization === `Bearer ${KEY}`)).toBe(true);
          expect(f.calls.some((c) => c.body.includes(KEY) || c.path.includes(KEY))).toBe(false);
        }),
      );
    },
  );

  it("strikes either secret out of a message", () => {
    const secrets = {
      secretKey: Redacted.make("sk_live_abc"),
      webhookSecret: Redacted.make("whsec_xyz"),
    };
    expect(scrub(secrets, "Invalid key sk_live_abc, and whsec_xyz twice: whsec_xyz")).toBe(
      "Invalid key [REDACTED], and [REDACTED] twice: [REDACTED]",
    );
  });
});

/** One call through the transport, within `limit` requests: what it came to, and Stripe's calls. */
const sendOnce = (f: FakeStripe, limit = ATTEMPTS, ms = 60_000) =>
  Effect.map(
    Effect.result(
      passingTime(
        send(
          f.client,
          { secretKey: Redacted.make(KEY), webhookSecret: Redacted.make(WEBHOOK_SECRET) },
          {
            method: "POST",
            path: "/v1/billing_portal/sessions",
            form: [
              ["customer", "cus_ws1"],
              ["return_url", "https://x.test"],
            ],
            idempotencyKey: "k1",
          },
        ).pipe(withBudget(limit, ms)),
      ),
    ),
    (r) => ({ r, keys: f.calls.map((c) => c.headers["idempotency-key"]), n: f.calls.length }),
  );

const failure = (r: Result.Result<unknown, { message: string; down: boolean }>) =>
  Result.isFailure(r) ? { message: r.failure.message, down: r.failure.down } : "ok";

describe("4. Stripe down is not Stripe saying no", () => {
  it.effect("a 5xx, a 429, a 409, no answer: sent again, with the same key", () =>
    Effect.gen(function* () {
      for (const fault of [
        { kind: "outage", status: 500 },
        { kind: "outage", status: 503 },
        { kind: "outage", status: 429 },
        { kind: "outage", status: 409 },
        { kind: "outage", status: 400, shouldRetry: "true" },
        { kind: "lose" },
        { kind: "hang" },
      ] as const) {
        const f = new FakeStripe().fail(() => true, fault, 1);
        const { r, keys } = yield* sendOnce(f);
        expect([fault, failure(r), keys]).toEqual([fault, "ok", ["k1", "k1"]]);
      }
    }),
  );

  it.effect("a 2xx garbled on the way: sent again under its key, Stripe's first answer back", () =>
    Effect.gen(function* () {
      const f = new FakeStripe().fail(() => true, { kind: "garble" }, 1);
      const { r, keys } = yield* sendOnce(f);
      expect([failure(r), keys, f.portals]).toEqual(["ok", ["k1", "k1"], 1]);
    }),
  );

  it.effect("a budget spent: the next call sends nothing, and fails `down`", () =>
    Effect.gen(function* () {
      const f = new FakeStripe();
      const secrets = {
        secretKey: Redacted.make(KEY),
        webhookSecret: Redacted.make(WEBHOOK_SECRET),
      };
      const get = send(f.client, secrets, { method: "GET", path: "/v1/checkout/sessions/cs_x" });
      const r = yield* Effect.result(
        Effect.andThen(Effect.ignore(get), get).pipe(withBudget(1, 60_000)),
      );
      expect([f.calls.length, failure(r)]).toEqual([
        1,
        { message: "GET /v1/checkout/sessions/cs_x: out of time or calls for Stripe", down: true },
      ]);
    }),
  );

  it.effect("a 4xx is Stripe's answer: sent once, and not `down`", () =>
    Effect.gen(function* () {
      for (const status of [400, 401, 402, 403, 404]) {
        const f = new FakeStripe().fail(() => true, { kind: "outage", status }, 9);
        const { r, n } = yield* sendOnce(f);
        expect([status, n, Result.isFailure(r) && r.failure.down]).toEqual([status, 1, false]);
      }
      // A 5xx Stripe says not to send again is not, and is still Stripe failing.
      const f = new FakeStripe().fail(
        () => true,
        { kind: "outage", status: 500, shouldRetry: "false" },
        9,
      );
      const { r, n } = yield* sendOnce(f);
      expect([n, failure(r)]).toEqual([
        1,
        {
          message:
            "/v1/billing_portal/sessions: Stripe answered 500 Internal Server Error: Stripe is having trouble",
          down: true,
        },
      ]);
    }),
  );

  it.effect("failing every time, the last answer counts, in the Rust's words, `down`", () =>
    Effect.gen(function* () {
      const f = new FakeStripe().fail(() => true, { kind: "outage", status: 502 }, 99);
      const { r, n } = yield* sendOnce(f);
      expect([n, failure(r)]).toEqual([
        ATTEMPTS,
        {
          message:
            "/v1/billing_portal/sessions: Stripe answered 502 Bad Gateway: Stripe is having trouble",
          down: true,
        },
      ]);
      // A reply lost after Stripe saved its answer is that answer again, sent once more; one
      // that never comes is no answer at all.
      const g = new FakeStripe().fail(() => true, { kind: "hang" }, 99);
      const lost = yield* sendOnce(g);
      expect(failure(lost.r)).toEqual({
        message: "POST /v1/billing_portal/sessions: Stripe did not answer",
        down: true,
      });
    }),
  );

  it.effect("for the caller: checkout and the portal 502, the webhook 500, as the Rust's", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", metadata: { installation_id: "1" } });
    f.fail(() => true, { kind: "outage", status: 503 }, 999);
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"], { status: "canceled" });
        expect(yield* checkout(a)).toEqual([
          502,
          "Stripe failed while MergeLoop started a checkout.",
        ]);
        expect(yield* post(a, "/api/w/1/billing/portal")).toEqual([
          502,
          "Stripe failed while MergeLoop opened the billing portal.",
        ]);
        expect(yield* hook(a, updated("sub_1"))).toEqual([500, "internal error"]);
      }),
    );
  });

  it.effect(
    "differs from the Rust on purpose: Stripe's words go to the log, never to a caller",
    () => {
      const f = new FakeStripe();
      f.addSubscription({ id: "sub_1", metadata: { installation_id: "1" } });
      f.fail(
        () => true,
        {
          kind: "outage",
          status: 402,
          type: "card_error",
          message: "Stripe says: cus_secret_thing",
        },
        999,
      );
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada"], { status: "canceled" });
          const answers = [
            yield* checkout(a),
            yield* post(a, "/api/w/1/billing/portal"),
            [0, (yield* a.fetch(toolCall("open_billing_portal", { workspace: 1 }, "tok"))).text],
          ];
          // The Rust's `stripe_error` answers `{path}: Stripe answered {status}: {message}`.
          expect(answers.map((x) => x[1]).join("\n")).not.toContain("Stripe says");
          expect(answers.slice(0, 2)).toEqual([
            [502, "Stripe failed while MergeLoop started a checkout."],
            [502, "Stripe failed while MergeLoop opened the billing portal."],
          ]);
          expect(answers[2]?.[1]).toContain(
            "Stripe failed while MergeLoop opened the billing portal.",
          );
          // An operator still reads what Stripe said, once each failure: the tool's too.
          const told = a.logs.filter((l) => l.includes("Stripe says: cus_secret_thing"));
          expect(told.length).toBe(3);
          expect(told.every((l) => l.includes("Stripe failed"))).toBe(true);
        }),
      );
    },
  );
});

describe("5. nothing is charged twice", () => {
  it.effect("a checkout sent again is the same session at Stripe, its URL the same", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        const first = yield* checkout(a);
        const again = yield* checkout(a);
        expect([first[0], again[0], urlOf(first[1]) === urlOf(again[1])]).toEqual([200, 200, true]);
        expect([a.stripe.sessions.size, openOf1(a).length]).toEqual([1, 1]);
        // A seat joins: the form changes, so the first session is expired, a second made.
        yield* (yield* Billing).addSeat(1, "bob", T0);
        const third = yield* checkout(a);
        expect(urlOf(third[1]) === urlOf(first[1])).toBe(false);
        expect(openOf1(a).map((s) => s.form.get("line_items[0][quantity]"))).toEqual(["2"]);
      }),
    );
  });

  it.effect(
    "cut before or after Stripe takes any of its calls, and sent again: one session, its own",
    () =>
      Effect.gen(function* () {
        let tried = 0;
        const found: Array<string> = [];
        // A first checkout (its customer made), and one of another form (an open session expired).
        for (const second of [false, true]) {
          for (const applied of [false, true]) {
            for (let at = 0; at < 6; at++) {
              const f = new FakeStripe();
              const a = app({ stripeApi: f });
              yield* a.run(
                Effect.gen(function* () {
                  yield* workspace(["ada"]);
                  if (second) {
                    expect((yield* checkout(a))[0]).toBe(200);
                    yield* (yield* Billing).addSeat(1, "bob", T0);
                  }
                  const from = f.calls.length;
                  f.fail(() => f.calls.length - from === at + 1, { kind: "cut", applied }, 1);
                  const cut = yield* Effect.exit(
                    a.fetch(req("POST", "/api/w/1/billing/checkout", { headers: COOKIE })),
                  );
                  if (cut._tag === "Success") return;
                  tried++;
                  const again = yield* checkout(a);
                  const open = openOf1(a);
                  const customers = [...f.customers].filter(
                    ([id, m]) => id !== "cus_ws1" && m.installation_id === "1",
                  ).length;
                  if (
                    again[0] !== 200 ||
                    open.length !== 1 ||
                    open[0]?.url !== urlOf(again[1]) ||
                    customers !== 1
                  ) {
                    found.push(
                      `${second ? "second" : "first"} cut at ${at} (${applied ? "after" : "before"}): ${again[0]}, ${open.length} open, ${customers} customers`,
                    );
                  }
                }),
              );
            }
          }
        }
        expect(found).toEqual([]);
        expect(tried).toBeGreaterThanOrEqual(18);
      }),
  );

  it.effect("cut at the customer's record, before or after it: one customer, one session", () =>
    Effect.gen(function* () {
      for (const after of [false, true]) {
        let armed = true;
        const options: AppOptions = {
          ledger: (l) => ({
            ...l,
            recordCustomer: (id, customer) =>
              Effect.suspend(() => {
                const write = l.recordCustomer(id, customer);
                if (!armed) return write;
                armed = false;
                return after ? Effect.andThen(write, Effect.die("cut")) : Effect.die("cut");
              }),
          }),
        };
        const a = app(options);
        yield* a.run(
          Effect.gen(function* () {
            yield* workspace(["ada"]);
            yield* Effect.exit(
              a.fetch(req("POST", "/api/w/1/billing/checkout", { headers: COOKIE })),
            );
            const again = yield* checkout(a);
            const open = openOf1(a);
            const customers = [...a.stripe.customers].filter(
              ([id, m]) => id !== "cus_ws1" && m.installation_id === "1",
            ).length;
            expect([
              after,
              again[0],
              open.length,
              open[0]?.url === urlOf(again[1]),
              customers,
            ]).toEqual([after, 200, 1, true, 1]);
          }),
        );
      }
    }),
  );

  it.effect("a session completed before its webhook: a second checkout is refused", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        yield* checkout(a);
        const [s] = openOf1(a);
        a.stripe.complete(s?.id ?? "", T0);
        // Another seat, so not the same form: the first attempt is retired, and found complete.
        yield* (yield* Billing).addSeat(1, "bob", T0);
        expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
        expect(a.stripe.subscriptions.size).toBe(1);
        // The same form, the webhook still late: Stripe's session again, completed, no second.
        expect([...a.stripe.sessions.values()].filter((x) => x.status === "open")).toEqual([]);
      }),
    );
  });

  it.effect("a subscription ended: its completed session does not stop a new checkout", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        yield* checkout(a);
        const [s] = openOf1(a);
        const sub = a.stripe.complete(s?.id ?? "", T0);
        sub.status = "canceled";
        yield* hook(a, updated(sub.id));
        const [status] = yield* checkout(a);
        expect([status, openOf1(a).length]).toEqual([200, 1]);
      }),
    );
  });

  it.effect("a session Stripe expired after its day: the next checkout opens one, only one", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        const first = yield* checkout(a);
        yield* TestClock.adjust("24 hours");
        yield* TestClock.adjust("1 minute");
        const now = T0 + DAY + 60_000;
        expect(a.stripe.open(now)).toEqual([]);
        const second = yield* checkout(a);
        expect(second[0]).toBe(200);
        expect(urlOf(first[1]) === urlOf(second[1])).toBe(false);
        expect(a.stripe.open(now).map((s) => s.url)).toEqual([urlOf(second[1])]);
      }),
    );
  });

  it.effect("Stripe forgetting its keys changes nothing: the next checkout reads Stripe", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        const first = yield* checkout(a);
        a.stripe.forgetKeys(0, T0);
        const again = yield* checkout(a);
        expect(urlOf(again[1])).toBe(urlOf(first[1]));
        expect([a.stripe.sessions.size, openOf1(a).length]).toEqual([1, 1]);
      }),
    );
  });

  it.effect("a 500 Stripe keeps under the key, its session made: found, not made twice", () => {
    const f = new FakeStripe();
    f.fail(
      (c) => c.method === "POST" && c.path === "/v1/checkout/sessions",
      { kind: "failsExecuted" },
      1,
    );
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        const [status, text] = yield* checkout(a);
        expect([status, f.sessions.size, openOf1(a).map((s) => s.url)]).toEqual([
          200,
          1,
          [urlOf(text)],
        ]);
      }),
    );
  });

  it.effect("seats: set once, prorated once, though the sync is cut after Stripe took it", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", quantity: 1, metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    const sync = Effect.provide(syncSeats, f.layer());
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada", "bob", "cy"], { status: "active", quantity: 1 });
        f.fail((c) => c.method === "POST", { kind: "cut", applied: true }, 1);
        expect((yield* Effect.exit(passingTime(sync)))._tag).toBe("Failure");
        const stored = () =>
          Effect.map(
            Effect.flatMap(Effect.service(Billing), (b) => b.subscription(1)),
            Option.map((s) => s.quantity),
          );
        expect(yield* stored()).toEqual(Option.some(1));
        // The cut's hold ends; the next sync finds Stripe already right, and sets nothing.
        yield* TestClock.adjust("1 minute");
        expect(yield* passingTime(sync)).toBe(1);
        expect(f.prorations).toEqual([{ sub: "sub_1", from: 1, to: 3 }]);
        expect(f.calls.filter((c) => c.method === "POST").length).toBe(1);
        expect(yield* stored()).toEqual(Option.some(3));
        expect(yield* passingTime(sync)).toBe(0);
      }),
    );
  });

  it.effect(
    "seats: a seat freed is not refunded, Stripe's own quantity decides the proration",
    () => {
      const f = new FakeStripe();
      // The store says 1; Stripe already bills 3 (a sync whose write was lost): no proration to 2.
      f.addSubscription({ id: "sub_1", quantity: 3, metadata: { installation_id: "1" } });
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada", "bob"], { status: "active", quantity: 1 });
          expect(yield* passingTime(Effect.provide(syncSeats, f.layer()))).toBe(1);
          const post = f.calls.find((c) => c.method === "POST");
          expect(new URLSearchParams(post?.body).get("proration_behavior")).toBe("none");
          expect([f.prorations, f.subscriptions.get("sub_1")?.quantity]).toEqual([[], 2]);
        }),
      );
    },
  );

  it.effect(
    "seats: a stored subscription Stripe says is another installation's is not billed",
    () => {
      const f = new FakeStripe();
      f.addSubscription({ id: "sub_1", quantity: 1, metadata: { installation_id: "2" } });
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada", "bob"], { status: "active", quantity: 1 });
          expect(yield* passingTime(Effect.provide(syncSeats, f.layer()))).toBe(0);
          expect([f.calls.map((c) => c.method), f.subscriptions.get("sub_1")?.quantity]).toEqual([
            // MergeLoop's product, then the subscription.
            ["GET", "GET"],
            1,
          ]);
        }),
      );
    },
  );

  it.effect(
    "seats: one sync at a time; one Stripe has ended is stored as ended, not billed",
    () => {
      const f = new FakeStripe();
      f.addSubscription({
        id: "sub_1",
        quantity: 1,
        status: "canceled",
        metadata: { installation_id: "1" },
      });
      const a = app({ stripeApi: f });
      const sync = Effect.provide(syncSeats, f.layer());
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada", "bob"], { status: "active", quantity: 1 });
          const ledger = yield* StripeLedger;
          expect(yield* ledger.holdSeatSync("other", T0, T0 + 30_000)).toBe(true);
          expect(yield* sync).toBe(0);
          expect(f.calls).toEqual([]);
          yield* ledger.releaseSeatSync("other");
          expect(yield* passingTime(sync)).toBe(0);
          expect(f.calls.map((c) => c.path)).toEqual([
            "/v1/prices/price_seat",
            "/v1/subscriptions/sub_1",
          ]);
          const stored = yield* (yield* Billing).subscription(1);
          expect(Option.map(stored, (s) => s.status)).toEqual(Option.some("canceled"));
          // Off: nothing.
          expect(yield* Effect.provide(syncSeats, Stripe.off)).toBe(0);
        }),
      );
    },
  );
});

describe("6. a webhook is the present only by asking", () => {
  it.effect("a trial's end is stored as Stripe gives it, in the store's milliseconds", () => {
    const f = new FakeStripe();
    f.addSubscription({
      id: "sub_1",
      status: "trialing",
      trialEnd: T0_SECS + 3 * 86_400,
      metadata: { installation_id: "1" },
    });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace([]);
        expect((yield* hook(a, updated("sub_1")))[0]).toBe(204);
        const stored = yield* (yield* Billing).subscription(1);
        expect(Option.flatMap(stored, (s) => s.trialEnd)).toEqual(Option.some(T0 + 3 * DAY));
        const view = yield* a.fetch(req("GET", "/api/w/1/billing", { headers: COOKIE }));
        expect((JSON.parse(view.text) as { trial_days_left: number }).trial_days_left).toBe(3);
      }),
    );
  });

  it.effect("events out of order, or twice, leave what Stripe says now", () => {
    const f = new FakeStripe();
    const sub = f.addSubscription({
      id: "sub_1",
      quantity: 2,
      status: "trialing",
      metadata: { installation_id: "1" },
    });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        sub.status = "active";
        sub.quantity = 4;
        // The newest event first, then an old one, then the newest again.
        for (const status of ["active", "trialing", "active"]) {
          const [code] = yield* hook(a, {
            type: "customer.subscription.updated",
            data: {
              object: { id: "sub_1", status, items: { data: [{ id: "si_x", quantity: 1 }] } },
            },
          });
          expect(code).toBe(204);
        }
        const stored = yield* (yield* Billing).subscription(1);
        expect(Option.map(stored, (s) => [s.status, s.quantity, s.item])).toEqual(
          Option.some(["active", 4, "si_sub_1"]),
        );
      }),
    );
  });

  it.effect("Stripe changing while a delivery writes: what is stored is Stripe's last word", () => {
    const f = new FakeStripe();
    const sub = f.addSubscription({ id: "sub_1", quantity: 2, metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        // After the first read, before the write: the customer adds seats.
        let reads = 0;
        f.arriving = () => {
          if (++reads === 2) sub.quantity = 5;
        };
        expect((yield* hook(a, updated("sub_1")))[0]).toBe(204);
        const stored = yield* (yield* Billing).subscription(1);
        expect(Option.map(stored, (s) => s.quantity)).toEqual(Option.some(5));
        expect(reads).toBe(3);
        // Changing at every read: written twice, then 500, for Stripe to send it again.
        f.arriving = () => {
          sub.quantity++;
        };
        expect(yield* hook(a, updated("sub_1"))).toEqual([500, "internal error"]);
      }),
    );
  });
});

describe("7. one budget per request", () => {
  it("each route's worst case is what `billing.ts` states", () => {
    expect([CHECKOUT_STRIPE_CALLS, CHECKOUT_CALLS, WEBHOOK_CALLS, SYNC_CALLS]).toEqual([
      24, 72, 18, 63,
    ]);
    // The sync's budget ends before its hold does, and both before the next minute's run.
    expect(SYNC_MS < SYNC_HOLD_MS && SYNC_HOLD_MS < 60_000).toBe(true);
  });

  it.effect("Stripe failing forever: each route stops at its budget, and in its time", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", metadata: { installation_id: "1" } });
    f.fail(() => true, { kind: "hang" }, 9999);
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"], { status: "canceled" });
        const timed = <A, E, R>(self: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const from = f.calls.length;
            const start = yield* Clock.currentTimeMillis;
            const out = yield* self;
            return [out, f.calls.length - from, (yield* Clock.currentTimeMillis) - start] as const;
          });
        // The clock moves only as the routes sleep: how far it got is how long each waited.
        const [c, cCalls, cMs] = yield* timed(checkout(a, sleptTime));
        expect(c[0]).toBe(502);
        expect(cCalls).toBeLessThanOrEqual(CHECKOUT_CALLS);
        expect(cMs).toBe(CHECKOUT_MS);
        const [w, wCalls, wMs] = yield* timed(hook(a, updated("sub_1"), sleptTime));
        expect(w[0]).toBe(500);
        expect(wCalls).toBeLessThanOrEqual(WEBHOOK_CALLS);
        expect(wMs).toBe(WEBHOOK_MS);
      }),
    );
  });
});

describe("9. the account is shared with other products", () => {
  it.effect("a subscription is MergeLoop's only by an installation its metadata names", () =>
    Effect.gen(function* () {
      for (const metadata of [
        {} as Record<string, string>,
        { product: "nebula" },
        { installation_id: "abc" },
        { installation_id: " 1" },
        { installation_id: "-1" },
        { installation_id: "18446744073709551616" },
        { installation_id: "9007199254740993" },
      ]) {
        const f = new FakeStripe();
        f.addSubscription({ id: "sub_x", metadata });
        const a = app({ stripeApi: f });
        const out = yield* a.run(
          Effect.gen(function* () {
            const r = yield* hook(a, updated("sub_x"));
            const sql = yield* SqlClient.SqlClient;
            return [r[0], (yield* sql<{ n: number }>`SELECT count(*) AS n FROM billing`)[0]?.n];
          }),
        );
        expect([metadata, out]).toEqual([metadata, [204, 0]]);
      }
      // A checkout of another product, with no subscription: no call.
      const a = app();
      yield* a.run(
        Effect.gen(function* () {
          const r = yield* hook(a, {
            type: "checkout.session.completed",
            data: { object: { subscription: null, mode: "payment" } },
          });
          expect([r[0], a.stripe.calls]).toEqual([204, []]);
        }),
      );
    }),
  );
});

describe("8. off stays off", () => {
  it.effect("an empty binding is unset, as the Rust's `var` reads it", () =>
    Effect.gen(function* () {
      const read = (env: Record<string, string>) =>
        Effect.result(
          Effect.provide(stripeConfig, ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        );
      const empty = {
        MERGELOOP_STRIPE_SECRET_KEY: "",
        MERGELOOP_STRIPE_WEBHOOK_SECRET: "",
        MERGELOOP_STRIPE_PRICE: "",
      };
      expect(yield* read(empty)).toEqual(Result.succeed(Option.none()));
      const one = yield* read({ ...empty, MERGELOOP_STRIPE_PRICE: "p" });
      expect(Result.isFailure(one)).toBe(true);
      // Each one empty among the others set: that one is unset, and the deployment stops.
      const set = {
        MERGELOOP_STRIPE_SECRET_KEY: "sk",
        MERGELOOP_STRIPE_WEBHOOK_SECRET: "wh",
        MERGELOOP_STRIPE_PRICE: "p",
      };
      for (const name of Object.keys(set)) {
        const r = yield* read({ ...set, [name]: "" });
        expect([name, Result.isFailure(r)]).toEqual([name, true]);
      }
      const all = yield* read({
        MERGELOOP_STRIPE_SECRET_KEY: "sk",
        MERGELOOP_STRIPE_WEBHOOK_SECRET: "wh",
        MERGELOOP_STRIPE_PRICE: "p",
      });
      expect(
        Result.map(
          all,
          Option.map((c: StripeConfig) => c.price),
        ),
      ).toEqual(Result.succeed(Option.some("p")));
      // As the Worker reads its bindings (Alchemy's `Workers/ConfigProvider.ts`): an empty
      // string is kept there, so only this rule makes it unset.
      const worker = (env: Record<string, string>) =>
        Effect.result(
          Effect.provide(
            stripeConfig,
            ConfigProvider.layer(ConfigProvider.fromUnknown(env, { preserveEmptyStrings: true })),
          ),
        );
      expect(yield* worker(empty)).toEqual(Result.succeed(Option.none()));
      for (const name of Object.keys(set)) {
        const r = yield* worker({ ...set, [name]: "" });
        expect(["worker", name, Result.isFailure(r)]).toEqual(["worker", name, true]);
      }
    }),
  );
});

const SECRETS = { secretKey: Redacted.make(KEY), webhookSecret: Redacted.make(WEBHOOK_SECRET) };

/** A turn of the real event loop, for the fake's answers to be read. */
const settle = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 5)));

describe("round 2: the transport, as each rule of it says", () => {
  it("a subscription's id is escaped in its path; a key on an object's prototype is no key", () => {
    expect(subscriptionPath("sub_a/b?c")).toBe("/v1/subscriptions/sub_a%2Fb%3Fc");
    expect(at(parseValue("{}") ?? null, "toString")).toBe(null);
    expect(at(parseValue('{"a":{}}') ?? null, "a", "constructor")).toBe(null);
  });

  it.effect("a redirect is Stripe failing to answer, and is never followed", () =>
    Effect.gen(function* () {
      for (const status of [300, 301, 302, 307, 308]) {
        const f = new FakeStripe().fail(
          () => true,
          { kind: "redirect", status, location: "https://evil.example/v1/billing_portal/sessions" },
          99,
        );
        const { r, n } = yield* sendOnce(f);
        expect([status, Result.isFailure(r) && r.failure.down, n]).toEqual([
          status,
          true,
          ATTEMPTS,
        ]);
        // Each request asked `fetch` not to follow, and none went anywhere but Stripe.
        expect(f.calls.every((c) => c.redirect === "manual")).toBe(true);
      }
    }),
  );

  it.effect("outside a budget, a call sends nothing and fails `down`", () =>
    Effect.gen(function* () {
      const f = new FakeStripe();
      const r = yield* Effect.result(
        send(f.client, SECRETS, { method: "GET", path: "/v1/subscriptions/sub_1" }),
      );
      expect([f.calls.length, failure(r)]).toEqual([
        0,
        { message: "GET /v1/subscriptions/sub_1: no budget for Stripe", down: true },
      ]);
    }),
  );

  it.effect("at its deadline, a call sends nothing", () =>
    Effect.gen(function* () {
      const f = new FakeStripe();
      const r = yield* Effect.result(
        send(f.client, SECRETS, { method: "GET", path: "/v1/subscriptions/sub_1" }).pipe(
          withBudget(5, 0),
        ),
      );
      expect([f.calls.length, Result.isFailure(r)]).toEqual([0, true]);
    }),
  );

  it.effect("no wait for a retry the deadline would not leave time to send", () =>
    Effect.gen(function* () {
      const f = new FakeStripe().fail(() => true, { kind: "outage", status: 503 }, 9);
      const before = yield* Clock.currentTimeMillis;
      const r = yield* Effect.result(
        send(f.client, SECRETS, { method: "GET", path: "/v1/subscriptions/sub_1" }).pipe(
          withBudget(5, 400),
        ),
      );
      expect([f.calls.length, failure(r), (yield* Clock.currentTimeMillis) - before]).toEqual([
        1,
        {
          message:
            "/v1/subscriptions/sub_1: Stripe answered 503 Service Unavailable: Stripe is having trouble",
          down: true,
        },
        0,
      ]);
    }),
  );

  it.effect("a retry waits half a second, then a second", () =>
    Effect.gen(function* () {
      const f = new FakeStripe().fail(() => true, { kind: "outage", status: 503 }, 2);
      const call = yield* Effect.forkChild(
        send(f.client, SECRETS, { method: "GET", path: "/v1/subscriptions/x" }).pipe(
          withBudget(5, 60_000),
          Effect.result,
        ),
      );
      const callsAfter = (ms: number) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(ms);
          for (let i = 0; i < 4; i++) yield* settle;
          return f.calls.length;
        });
      expect(yield* callsAfter(0)).toBe(1);
      expect(yield* callsAfter(499)).toBe(1);
      expect(yield* callsAfter(1)).toBe(2);
      expect(yield* callsAfter(999)).toBe(2);
      expect(yield* callsAfter(1)).toBe(3);
      yield* Fiber.join(call);
    }),
  );

  it.effect("an expiry is sent under one key, the session's own, however often", () =>
    Effect.gen(function* () {
      const f = new FakeStripe();
      const api = make(CONFIG, f.client);
      yield* Effect.exit(api.expireCheckout("cs_9").pipe(withBudget(5, 60_000)));
      yield* Effect.exit(api.expireCheckout("cs_9").pipe(withBudget(5, 60_000)));
      expect(f.calls.map((c) => c.headers["idempotency-key"])).toEqual([
        "mergeloop-expire-cs_9",
        "mergeloop-expire-cs_9",
      ]);
    }),
  );

  it.effect("a trial's end below zero, or past what milliseconds hold, is none", () =>
    Effect.gen(function* () {
      const f = new FakeStripe();
      f.addSubscription({ id: "sub_neg", trialEnd: -5, metadata: { installation_id: "1" } });
      f.addSubscription({
        id: "sub_big",
        trialEnd: Number.MAX_SAFE_INTEGER,
        metadata: { installation_id: "1" },
      });
      f.addSubscription({
        id: "sub_ok",
        trialEnd: 1_800_000_000,
        metadata: { installation_id: "1" },
      });
      const api = make(CONFIG, f.client);
      const trial = (id: string) =>
        Effect.map(
          api.subscription(id).pipe(withBudget(3, 60_000)),
          (s) => s.subscription.trialEnd,
        );
      expect([yield* trial("sub_neg"), yield* trial("sub_big"), yield* trial("sub_ok")]).toEqual([
        Option.none(),
        Option.none(),
        Option.some(1_800_000_000_000),
      ]);
    }),
  );
});

describe("round 2: the webhook stores the workspace's newest subscription", () => {
  for (const [field, change] of [
    ["status", (s: Sub) => (s.status = "past_due")],
    ["trial end", (s: Sub) => (s.trialEnd = 1_900_000_000)],
    ["quantity", (s: Sub) => (s.quantity = 7)],
  ] as const) {
    it.effect(`Stripe's ${field} changing after the write: written again`, () => {
      const f = new FakeStripe();
      const sub = f.addSubscription({
        id: "sub_1",
        status: "trialing",
        metadata: { installation_id: "1" },
      });
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          let reads = 0;
          f.arriving = (c) => {
            if (c.path === "/v1/subscriptions/sub_1" && ++reads === 2) change(sub);
          };
          expect((yield* hook(a, updated("sub_1")))[0]).toBe(204);
          const now = Option.getOrThrow(yield* (yield* Billing).subscription(1));
          expect([now.status, now.trialEnd, now.quantity]).toEqual([
            sub.status,
            sub.trialEnd === null ? Option.none() : Option.some(sub.trialEnd * 1000),
            sub.quantity,
          ]);
        }),
      );
    });
  }

  it.effect("of two that bill, the one Stripe made later, in whichever order events come", () =>
    Effect.gen(function* () {
      for (const order of [
        ["sub_a", "sub_b"],
        ["sub_b", "sub_a"],
      ]) {
        const f = new FakeStripe();
        f.addSubscription({ id: "sub_a", created: 100, metadata: { installation_id: "1" } });
        f.addSubscription({ id: "sub_b", created: 200, metadata: { installation_id: "1" } });
        const a = app({ stripeApi: f });
        const stored = yield* a.run(
          Effect.gen(function* () {
            for (const id of order) expect((yield* hook(a, updated(id)))[0]).toBe(204);
            return Option.map(yield* (yield* Billing).subscription(1), (s) => s.id);
          }),
        );
        expect([order, stored]).toEqual([order, Option.some("sub_b")]);
      }
    }),
  );
});

describe("round 2: one seat sync at a time, in fact", () => {
  it.effect("holds the sync through every call to Stripe, and lets it go after", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", quantity: 1, metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada", "bob"], { status: "active", quantity: 1 });
        const sql = yield* SqlClient.SqlClient;
        const seen: Array<string> = [];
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
                  const row = rows[0];
                  seen.push(
                    row !== undefined && row.holder !== "" && row.held_until > now
                      ? "held"
                      : `not held for ${r.method} ${new URL(r.url).pathname}`,
                  );
                  return yield* f.client.execute(r);
                }),
              ),
            ),
          ),
        );
        expect(yield* passingTime(Effect.provide(syncSeats, watched))).toBe(1);
        // MergeLoop's product, the subscription, the seats set: each while held.
        expect(seen).toEqual(["held", "held", "held"]);
        // Released: another takes it at once.
        const now = yield* Clock.currentTimeMillis;
        expect(yield* (yield* StripeLedger).holdSeatSync("next", now, now + 1)).toBe(true);
      }),
    );
  });
});

const isCreate = (c: { method: string; path: string }) =>
  c.method === "POST" && c.path === "/v1/checkout/sessions";
const isExpire = (c: { method: string; path: string }) =>
  c.method === "POST" && c.path.endsWith("/expire");

describe("round 2: what the mutation pass asked for, a checkout", () => {
  it.effect(
    "a key another request used for another form: the sessions read again, one made",
    () => {
      const f = new FakeStripe();
      f.fail(
        isCreate,
        {
          kind: "outage",
          status: 400,
          type: "idempotency_error",
          message: "Keys for idempotent requests can only be used with the same parameters.",
        },
        1,
      );
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada"]);
          const [status, text] = yield* checkout(a);
          expect([status, f.open(T0).map((s) => s.url)]).toEqual([200, [urlOf(text)]]);
        }),
      );
    },
  );

  it.effect("a customer Stripe bills already: refused before any session is made", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", status: "active", metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"], { status: "canceled" });
        expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
        expect([f.sessions.size, f.calls.filter(isCreate).length]).toEqual([0, 0]);
      }),
    );
  });

  it.effect(
    "a session completed while the checkout ran: the one it made goes, and it says so",
    () => {
      const f = new FakeStripe();
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada"]);
          expect((yield* checkout(a))[0]).toBe(200);
          yield* (yield* Billing).addSeat(1, "bob", T0);
          // As the first session is expired, its customer completes it: that one only.
          let once = false;
          f.arriving = (c) => {
            if (!isExpire(c) || once) return;
            once = true;
            for (const s of f.open(T0)) if (c.path.includes(s.id)) f.complete(s.id, T0);
          };
          expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
          expect(f.open(T0)).toEqual([]);
          expect(f.billing().length).toBe(1);
        }),
      );
    },
  );

  it.effect(
    "no trial for a customer Stripe has had a subscription of, though the store has none",
    () => {
      const a = app();
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada"]);
          expect((yield* checkout(a))[0]).toBe(200);
          const [s] = a.stripe.open(T0);
          const sub = a.stripe.complete(s?.id ?? "", T0);
          sub.status = "canceled";
          // No webhook came: the store has no subscription, Stripe has an ended one.
          expect((yield* checkout(a))[0]).toBe(200);
          const [again] = a.stripe.open(T0);
          expect(again?.form.get("subscription_data[trial_period_days]")).toBe(null);
        }),
      );
    },
  );

  it.effect(
    "a 500 Stripe keeps under the key, nothing made: the next round's key makes one",
    () => {
      const f = new FakeStripe();
      f.fail(isCreate, { kind: "failsSaved" }, 1);
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada"]);
          const [status, text] = yield* checkout(a);
          expect([status, f.open(T0).map((s) => s.url)]).toEqual([200, [urlOf(text)]]);
          expect(
            new Set(f.calls.filter(isCreate).map((c) => c.headers["idempotency-key"])).size,
          ).toBe(2);
        }),
      );
    },
  );

  it.effect("two checkouts of different forms at once, the first slow: one session open", () => {
    const f = new FakeStripe();
    f.fail(isCreate, { kind: "slow", ms: 3_000 }, 1);
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        const first = yield* Effect.forkChild(checkout(a));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* (yield* Billing).addSeat(1, "bob", T0);
        const second = yield* checkout(a);
        const one = yield* Fiber.join(first);
        // The second waits on the first's key while it runs, and is refused cleanly or finds it.
        expect(one[0]).toBe(200);
        expect([200, 502]).toContain(second[0]);
        const answered = [one, second].filter(([s]) => s === 200).map(([, t]) => urlOf(t));
        expect(f.open(T0).length).toBe(1);
        expect(answered).toContain(f.open(T0)[0]?.url);
      }),
    );
  });

  it.effect("an open session Stripe fails to expire: no second made beside it", () => {
    const f = new FakeStripe();
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        expect((yield* checkout(a))[0]).toBe(200);
        yield* (yield* Billing).addSeat(1, "bob", T0);
        f.fail(isExpire, { kind: "outage", status: 503 }, 9);
        expect((yield* checkout(a))[0]).toBe(502);
        expect(f.open(T0).length).toBe(1);
      }),
    );
  });

  it.effect("a session that stopped being open before its expiry: the checkout goes on", () => {
    const f = new FakeStripe();
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        expect((yield* checkout(a))[0]).toBe(200);
        yield* (yield* Billing).addSeat(1, "bob", T0);
        f.arriving = (c) => {
          if (!isExpire(c)) return;
          for (const s of f.sessions.values()) if (c.path.includes(s.id)) s.status = "expired";
        };
        const [status, text] = yield* checkout(a);
        expect([status, f.open(T0).map((s) => s.url)]).toEqual([200, [urlOf(text)]]);
      }),
    );
  });

  it.effect("a subscription Stripe will never bill again does not stop a checkout", () => {
    const f = new FakeStripe();
    f.addSubscription({
      id: "sub_1",
      status: "incomplete_expired",
      metadata: { installation_id: "1" },
    });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"], { status: "incomplete_expired" });
        expect((yield* checkout(a))[0]).toBe(200);
        expect(f.open(T0).length).toBe(1);
      }),
    );
  });

  it.effect("another product's subscription on the customer does not stop a checkout", () => {
    const f = new FakeStripe();
    f.addSubscription({
      id: "sub_theirs",
      status: "active",
      price: "price_other_product",
      metadata: { installation_id: "1" },
    });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"], { status: "canceled" });
        expect((yield* checkout(a))[0]).toBe(200);
        expect(f.open(T0).length).toBe(1);
      }),
    );
  });
});

describe("round 2: what the mutation pass asked for, the webhook", () => {
  it.effect("of two, the later by when Stripe made it, not by its id", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_z", created: 100, metadata: { installation_id: "1" } });
    f.addSubscription({ id: "sub_a", created: 200, metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* hook(a, updated("sub_a"));
        yield* hook(a, updated("sub_z"));
        expect(Option.map(yield* (yield* Billing).subscription(1), (s) => s.id)).toEqual(
          Option.some("sub_a"),
        );
      }),
    );
  });

  it.effect("one that bills over a later one that ended", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_live", created: 100, metadata: { installation_id: "1" } });
    f.addSubscription({
      id: "sub_gone",
      status: "canceled",
      created: 200,
      metadata: { installation_id: "1" },
    });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* hook(a, updated("sub_live"));
        yield* hook(a, updated("sub_gone"));
        expect(Option.map(yield* (yield* Billing).subscription(1), (s) => s.id)).toEqual(
          Option.some("sub_live"),
        );
      }),
    );
  });

  it.effect("a stored one Stripe says is now another's, or has none of: replaced", () =>
    Effect.gen(function* () {
      for (const stored of ["sub_moved", "sub_unknown"]) {
        const f = new FakeStripe();
        f.addSubscription({ id: "sub_moved", created: 900, metadata: { installation_id: "2" } });
        f.addSubscription({ id: "sub_1", created: 100, metadata: { installation_id: "1" } });
        const a = app({ stripeApi: f });
        const now = yield* a.run(
          Effect.gen(function* () {
            yield* (yield* Billing).setSubscription(1, {
              customer: "cus_ws1",
              id: stored,
              item: "si",
              status: "active",
              quantity: 1,
              trialEnd: Option.none(),
            });
            const [status] = yield* hook(a, updated("sub_1"));
            return [status, Option.map(yield* (yield* Billing).subscription(1), (s) => s.id)];
          }),
        );
        expect([stored, now]).toEqual([stored, [204, Option.some("sub_1")]]);
      }
    }),
  );

  it.effect("a subscription stored as Stripe has it: nothing written again", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* hook(a, updated("sub_1"));
        const from = a.store.length;
        yield* hook(a, updated("sub_1"));
        expect(a.store.slice(from).filter((c) => c === "billing.replaceSubscription")).toEqual([]);
      }),
    );
  });

  it.effect(
    "another product's subscription that bills, newer, naming the workspace: not stored",
    () => {
      const f = new FakeStripe();
      f.addSubscription({ id: "sub_live", created: 100, metadata: { installation_id: "1" } });
      f.addSubscription({
        id: "sub_theirs",
        created: 200,
        price: "price_other_product",
        metadata: { installation_id: "1" },
      });
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* hook(a, updated("sub_live"));
          yield* hook(a, updated("sub_theirs"));
          expect(Option.map(yield* (yield* Billing).subscription(1), (s) => s.id)).toEqual(
            Option.some("sub_live"),
          );
        }),
      );
    },
  );
});

describe("round 2: what the mutation pass asked for, the seat sync", () => {
  for (const status of ["active", "canceled"]) {
    it.effect(`a run whose hold another took writes nothing (Stripe's ${status})`, () => {
      const f = new FakeStripe();
      f.addSubscription({ id: "sub_1", status, quantity: 1, metadata: { installation_id: "1" } });
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada", "bob"], { status: "active", quantity: 1 });
          const sql = yield* SqlClient.SqlClient;
          // While the run reads Stripe, the hold goes to another.
          let stolen = false;
          const stealing = Stripe.layer(CONFIG).pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((r) =>
                  Effect.gen(function* () {
                    if (!stolen) {
                      stolen = true;
                      const now = yield* Clock.currentTimeMillis;
                      yield* Effect.orDie(
                        sql`UPDATE seat_sync_runs
                          SET holder = 'other', held_until = ${now + 60_000} WHERE id = 1`,
                      );
                    }
                    return yield* f.client.execute(r);
                  }),
                ),
              ),
            ),
          );
          yield* passingTime(Effect.provide(syncSeats, stealing));
          expect(f.calls.filter((c) => c.method === "POST")).toEqual([]);
          const s = Option.getOrThrow(yield* (yield* Billing).subscription(1));
          expect([s.status, s.quantity]).toEqual(["active", 1]);
        }),
      );
    });
  }
});

describe("round 3: what its mutation pass asked for", () => {
  for (const status of [500, 502, 503, 504]) {
    it.effect(`P01: a ${status} Stripe did not keep moves no request to a key of its own`, () => {
      const f = new FakeStripe();
      const a = app({ stripeApi: f });
      return a.run(
        Effect.gen(function* () {
          yield* workspace(["ada"]);
          f.fail(isCreate, { kind: "outage", status }, 3);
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
  }

  it.effect("P04: a create the budget left nothing for fails at once, in its own words", () =>
    Effect.gen(function* () {
      const f = new FakeStripe();
      const api = make(CONFIG, f.client);
      const r = yield* Effect.result(
        openSession(api, "cus_ws1", [["mode", "subscription"]], "mark").pipe(withBudget(2, 60_000)),
      );
      expect(Result.isFailure(r) && r.failure.message).toBe(
        "POST /v1/checkout/sessions: out of time or calls for Stripe",
      );
      expect(f.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        "GET /v1/checkout/sessions",
        "GET /v1/checkout/sessions",
      ]);
    }),
  );

  it.effect("P08: open sessions past a page are refused, not read in part", () => {
    const f = new FakeStripe();
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        f.fail(
          (c) =>
            c.method === "GET" &&
            c.path === "/v1/checkout/sessions" &&
            c.query.get("status") === "open",
          { kind: "answer", status: 200, body: { data: [], has_more: true } },
          9,
        );
        const [status, text] = yield* checkout(a);
        expect([status, text]).toEqual([502, "Stripe failed while MergeLoop started a checkout."]);
        expect(
          a.logs.some((l) => l.includes("/v1/checkout/sessions: more than MergeLoop reads")),
        ).toBe(true);
        expect(f.sessions.size).toBe(0);
      }),
    );
  });

  it.effect("P10: subscriptions past the pages read are refused, not read in part", () => {
    const f = new FakeStripe();
    for (let i = 0; i < 201; i++) {
      f.addSubscription({
        id: `sub_old_${i}`,
        status: "canceled",
        metadata: { installation_id: "1" },
      });
    }
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"], { status: "canceled", id: "sub_old_0" });
        expect(yield* checkout(a)).toEqual([
          502,
          "Stripe failed while MergeLoop started a checkout.",
        ]);
        expect(a.logs.some((l) => l.includes("/v1/subscriptions: more than MergeLoop reads"))).toBe(
          true,
        );
        expect(f.sessions.size).toBe(0);
      }),
    );
  });

  it.effect("P15: one that bills over a later one ended", () => {
    const f = new FakeStripe();
    f.addSubscription({
      id: "sub_unpaid",
      status: "unpaid",
      created: 100,
      metadata: { installation_id: "1" },
    });
    f.addSubscription({
      id: "sub_gone",
      status: "canceled",
      created: 200,
      metadata: { installation_id: "1" },
    });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* hook(a, updated("sub_unpaid"));
        yield* hook(a, updated("sub_gone"));
        expect(Option.map(yield* (yield* Billing).subscription(1), (s) => s.id)).toEqual(
          Option.some("sub_unpaid"),
        );
      }),
    );
  });

  it.effect("P23: its own session found beside another: the last look still runs", () => {
    const f = new FakeStripe();
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        expect((yield* checkout(a))[0]).toBe(200);
        const [mine] = f.open(T0);
        // Another open session of MergeLoop's for the customer, made elsewhere (the Rust's, say),
        // completed as it is expired.
        const other = f.addSession(
          mine?.customer ?? "",
          "open",
          T0,
          new URLSearchParams([
            ["line_items[0][price]", "price_seat"],
            ["line_items[0][quantity]", "1"],
            ["subscription_data[metadata][installation_id]", "1"],
          ]),
        );
        f.arriving = (c) => {
          if (c.path === `/v1/checkout/sessions/${other.id}/expire` && other.status === "open") {
            f.complete(other.id, T0);
          }
        };
        expect(yield* checkout(a)).toEqual([502, "already subscribed"]);
        expect(f.open(T0)).toEqual([]);
      }),
    );
  });

  it.effect("P24: more open sessions than a round expires: refused, none expired", () => {
    const f = new FakeStripe();
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada"]);
        expect((yield* checkout(a))[0]).toBe(200);
        const [mine] = f.open(T0);
        for (let i = 0; i < 3; i++) f.addSession(mine?.customer ?? "", "open", T0);
        expect((yield* checkout(a))[0]).toBe(502);
        expect(f.calls.some((c) => c.path.endsWith("/expire"))).toBe(false);
        expect(f.open(T0).length).toBe(4);
      }),
    );
  });

  it.effect("P28: a hold that ends before the budget does stops the seat change", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", quantity: 1, metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada", "bob"], { status: "active", quantity: 1 });
        const sql = yield* SqlClient.SqlClient;
        let shortened = false;
        // While the run reads Stripe, its own hold is cut to a second from now.
        const shortening = Stripe.layer(CONFIG).pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((r) =>
                Effect.gen(function* () {
                  if (!shortened && r.url.endsWith("/v1/subscriptions/sub_1")) {
                    shortened = true;
                    const now = yield* Clock.currentTimeMillis;
                    yield* Effect.orDie(
                      sql`UPDATE seat_sync_runs SET held_until = ${now + 1_000} WHERE id = 1`,
                    );
                  }
                  return yield* f.client.execute(r);
                }),
              ),
            ),
          ),
        );
        yield* passingTime(Effect.provide(syncSeats, shortening));
        expect(f.calls.filter((c) => c.method === "POST")).toEqual([]);
      }),
    );
  });

  it.effect("P29: a run that leaves nothing due says nothing of it", () => {
    const f = new FakeStripe();
    f.addSubscription({ id: "sub_1", quantity: 1, metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        yield* workspace(["ada", "bob"], { status: "active", quantity: 1 });
        expect(yield* passingTime(Effect.provide(syncSeats, f.layer()))).toBe(1);
        expect(a.logs.some((l) => l.includes("seats still due"))).toBe(false);
      }),
    );
  });
});
