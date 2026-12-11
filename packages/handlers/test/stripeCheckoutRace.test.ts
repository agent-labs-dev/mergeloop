import { it } from "@effect/vitest";
import { Billing, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { expect } from "vitest";
import { openSession } from "../src/billing.ts";
import { Stripe, type StripeApi } from "../src/Stripe.ts";
import { CONFIG, FakeStripe } from "./fakeStripe.ts";
import { app, req, session, T0 } from "./support.ts";

it.effect(
  "concurrent checkouts cannot create two payable sessions between the open and newest reads",
  () => {
    const f = new FakeStripe();
    let resume!: () => void;
    const gate = new Promise<void>((r) => {
      resume = r;
    });
    let reached!: () => void;
    const paused = new Promise<void>((r) => {
      reached = r;
    });
    let blocked = false;
    const client = HttpClient.make((r) =>
      Effect.gen(function* () {
        const url = new URL(r.url);
        if (
          !blocked &&
          r.method === "GET" &&
          url.pathname === "/v1/checkout/sessions" &&
          url.searchParams.get("limit") === "1"
        ) {
          blocked = true;
          reached();
          yield* Effect.promise(() => gate);
        }
        return yield* f.client.execute(r);
      }),
    );
    const a = app({
      stripeApi: f,
      stripe: Stripe.layer(CONFIG).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      ),
    });
    const checkout = () =>
      a.fetch(
        req("POST", "/api/w/1/billing/checkout", {
          headers: { cookie: "mp_session=tok" },
        }),
      );
    return a.run(
      Effect.gen(function* () {
        yield* session("tok", { checkedAt: T0 + 86_400_000, expiresAt: T0 + 86_400_000 });
        yield* (yield* Workspaces).saveWorkspaces(
          [{ installationId: 1, account: "acme", accountType: "Organization", avatarUrl: "" }],
          T0,
        );
        const first = yield* Effect.forkChild(checkout());
        yield* Effect.promise(() => paused);
        const second = yield* checkout();
        expect(second.status).toBe(200);
        resume();
        const firstAnswer = yield* Fiber.join(first);
        expect([200, 502]).toContain(firstAnswer.status);
        // Completing all payable sessions must bill only once, including after a refusal.
        for (const s of f.open(T0)) f.complete(s.id, T0);
        expect(f.billing().length).toBe(1);
      }),
    );
  },
);

// Beyond the review's interleaving: three checkouts, and the reads after the makes racing.

it.effect(
  "three checkouts, each paused where another's make lands, leave one session to pay",
  () => {
    const f = new FakeStripe();
    // The first and the third reads of the newest session wait, each until let go.
    const waits: Array<{ reached: () => void; go: Promise<void>; release: () => void }> = [];
    const reachedAt: Array<Promise<void>> = [];
    for (let i = 0; i < 2; i++) {
      let release!: () => void;
      const go = new Promise<void>((r) => {
        release = r;
      });
      let reached!: () => void;
      reachedAt.push(
        new Promise<void>((r) => {
          reached = r;
        }),
      );
      waits.push({ reached, go, release });
    }
    let newestReads = 0;
    const client = HttpClient.make((r) =>
      Effect.gen(function* () {
        const url = new URL(r.url);
        if (
          r.method === "GET" &&
          url.pathname === "/v1/checkout/sessions" &&
          url.searchParams.get("limit") === "1"
        ) {
          const n = newestReads++;
          const w = n === 0 ? waits[0] : n === 2 ? waits[1] : undefined;
          if (w !== undefined) {
            w.reached();
            yield* Effect.promise(() => w.go);
          }
        }
        return yield* f.client.execute(r);
      }),
    );
    const a = app({
      stripeApi: f,
      stripe: Stripe.layer(CONFIG).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      ),
    });
    const checkout = () =>
      a.fetch(req("POST", "/api/w/1/billing/checkout", { headers: { cookie: "mp_session=tok" } }));
    return a.run(
      Effect.gen(function* () {
        yield* session("tok", { checkedAt: T0 + 86_400_000, expiresAt: T0 + 86_400_000 });
        yield* (yield* Workspaces).saveWorkspaces(
          [{ installationId: 1, account: "acme", accountType: "Organization", avatarUrl: "" }],
          T0,
        );
        // The first waits before its newest read; the second makes a session and returns.
        const first = yield* Effect.forkChild(checkout());
        yield* Effect.promise(() => reachedAt[0] as Promise<void>);
        expect((yield* checkout()).status).toBe(200);
        // Two seats taken (a checkout bills one at least): the third's form is another, so it expires the second's session and
        // waits before its own newest read.
        yield* (yield* Billing).addSeat(1, "ada", T0);
        yield* (yield* Billing).addSeat(1, "bob", T0);
        const third = yield* Effect.forkChild(checkout());
        yield* Effect.promise(() => reachedAt[1] as Promise<void>);
        // Each now reads another newest session: three keys, each a session made.
        waits[0]?.release();
        const one = yield* Fiber.join(first);
        waits[1]?.release();
        const three = yield* Fiber.join(third);
        expect([one.status, three.status]).toEqual([200, 200]);
        expect(f.open(T0).length).toBe(1);
        for (const s of f.open(T0)) f.complete(s.id, T0);
        expect(f.billing().length).toBe(1);
      }),
    );
  },
);

it.effect("two makes under two keys, both read again after both: the older alone stays open", () =>
  Effect.gen(function* () {
    // Stripe as the two requests meet it: neither sees a session open at first; each reads
    // another newest; both makes land before either reads again.
    const sessions: Array<{ id: string; status: string }> = [];
    let newest = 0;
    let made = 0;
    let bothMade!: () => void;
    const both = new Promise<void>((r) => {
      bothMade = r;
    });
    const view = (s: { id: string; status: string }) => ({
      id: s.id,
      status: s.status,
      url: `https://checkout.stripe.com/c/pay/${s.id}`,
      form: "m",
    });
    // The first two reads of the open sessions are both made before either make.
    let firstReads = 0;
    let bothRead!: () => void;
    const read = new Promise<void>((r) => {
      bothRead = r;
    });
    const openNow = () =>
      sessions
        .filter((s) => s.status === "open")
        .reverse()
        .map(view);
    const stripe = {
      openSessionsOf: () =>
        Effect.gen(function* () {
          if (firstReads >= 2) return openNow();
          const seen = openNow();
          if (++firstReads === 2) bothRead();
          yield* Effect.promise(() => read);
          return seen;
        }),
      newestSessionOf: () => Effect.succeed(Option.some(`cs_seen_${newest++}`)),
      createCheckout: () =>
        Effect.gen(function* () {
          const id = `cs_${++made}`;
          sessions.push({ id, status: "open" });
          if (made === 2) bothMade();
          yield* Effect.promise(() => both);
          return { url: `https://checkout.stripe.com/c/pay/${id}`, session: Option.some(id) };
        }),
      expireCheckout: (id: string) =>
        Effect.sync(() => {
          const s = sessions.find((x) => x.id === id);
          if (s !== undefined) s.status = "expired";
        }),
    } as unknown as StripeApi;
    // Another form than the open one, so neither takes the other's: each makes its own.
    const opened = yield* Effect.all(
      [openSession(stripe, "cus_1", [], "x"), openSession(stripe, "cus_1", [], "y")],
      { concurrency: "unbounded" },
    );
    expect(sessions.filter((s) => s.status === "open").map((s) => s.id)).toEqual(["cs_1"]);
    expect(opened.map((o) => Option.getOrNull(o.session))).toEqual(["cs_1", "cs_1"]);
  }),
);
