// Generated interleavings of concurrent checkouts for one workspace, against the fake Stripe only.
// Every call to Stripe waits at a gate; a seeded scheduler lets one waiting call go at a time, in
// any order, once every checkout is waiting or has answered. Between steps the workspace's seats
// may change (another form), and a URL handed out may be paid at once. In half the runs a call
// Stripe carried out may answer 401 instead, failing its checkout where it stood (a session made
// and never checked, say). At the end every URL handed out is paid, and, where no call failed,
// every session still open. Whatever the order: one subscription bills at most; and where no call
// failed, once every checkout has answered, one session at most is open.
import { it } from "@effect/vitest";
import { Billing, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { expect } from "vitest";
import { TRY_AGAIN } from "../src/billing.ts";
import { Stripe } from "../src/Stripe.ts";
import { CONFIG, FakeStripe } from "./fakeStripe.ts";
import { app, req, session, T0 } from "./support.ts";

/** mulberry32: a small PRNG, so a failing seed runs again the same. */
const rng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const CHECKOUTS = [2, 3, 4];

const tick = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 0)));

const run = (seed: number, n: number) => {
  const random = rng(seed);
  const faulty = seed % 2 === 0;
  let failed = 0;
  const f = new FakeStripe();
  const waiting: Array<() => void> = [];
  const client = HttpClient.make((r) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => new Promise<void>((go) => waiting.push(go)));
      const answer = yield* f.client.execute(r);
      if (!faulty || random() >= 0.1) return answer;
      failed++;
      const error = { error: { type: "invalid_request_error", message: "planted" } };
      return HttpClientResponse.fromWeb(r, Response.json(error, { status: 401 }));
    }),
  );
  const a = app({
    stripeApi: f,
    stripe: Stripe.layer(CONFIG).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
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
      const billing = yield* Billing;
      let seats = 0;
      const fibers = [];
      const answers: Array<{ status: number; text: string } | undefined> = [];
      for (let i = 0; i < n; i++) {
        // Another seat before this one starts: its form is another than the ones before.
        if (random() < 0.3) yield* billing.addSeat(1, `seat${++seats}`, T0);
        const k = i;
        answers.push(undefined);
        fibers.push(
          yield* Effect.forkChild(
            Effect.tap(checkout(), (r) =>
              Effect.sync(() => {
                answers[k] = r;
              }),
            ),
          ),
        );
      }
      const paid = new Set<number>();
      const handedOut = new Set<string>();
      for (let steps = 0; ; steps++) {
        if (steps > 2_000) throw new Error(`seed ${seed}: no progress`);
        // Settle: every checkout waits at a gate or has answered.
        for (let spins = 0; ; spins++) {
          if (spins > 500) throw new Error(`seed ${seed}: a checkout neither waits nor answers`);
          const answered = answers.filter((x) => x !== undefined).length;
          if (waiting.length + answered >= n && (waiting.length > 0 || answered === n)) break;
          yield* tick;
        }
        // A URL handed out is paid at once, sometimes, while others still run.
        answers.forEach((x, k) => {
          if (x?.status !== 200 || paid.has(k)) return;
          paid.add(k);
          const id = (JSON.parse(x.text) as { url: string }).url.split("/").at(-1) as string;
          handedOut.add(id);
          if (random() < 0.5) return;
          if (f.open(T0).some((s) => s.id === id)) f.complete(id, T0);
        });
        if (waiting.length === 0) break;
        const [go] = waiting.splice(Math.floor(random() * waiting.length), 1);
        go?.();
      }
      for (const fiber of fibers) yield* Fiber.join(fiber);
      for (const x of answers) {
        expect(x?.status, `seed ${seed}`).toBeOneOf([200, 502]);
        if (x?.status === 502 && failed === 0) {
          expect(x.text, `seed ${seed}`).toMatch(new RegExp(`${TRY_AGAIN}|already subscribed`));
        }
      }
      const open = f.open(T0);
      if (failed === 0) {
        expect(open.length, `seed ${seed}: open after every answer`).toBeLessThanOrEqual(1);
      }
      for (const s of open) if (failed === 0 || handedOut.has(s.id)) f.complete(s.id, T0);
      expect(f.billing().length, `seed ${seed}: subscriptions billing`).toBeLessThanOrEqual(1);
      return answers.map((x) => x?.status);
    }),
  );
};

/** For 2, 3 and 4 checkouts, `seeds` orders of their calls: `CHECKOUT_SEEDS` if set. */
export const orders = (seeds: number) => {
  const SEEDS = Number(process.env.CHECKOUT_SEEDS ?? seeds);
  for (const n of CHECKOUTS) {
    it.effect(
      `${n} concurrent checkouts, ${SEEDS} orders of their Stripe calls: one subscription at most`,
      () =>
        Effect.gen(function* () {
          const outcomes = new Map<string, number>();
          for (let seed = 1; seed <= SEEDS; seed++) {
            const statuses = yield* run(seed * 7919 + n, n);
            const key = statuses.join(",");
            outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
          }
          // The orders reach both a session handed out and a refusal.
          const all = [...outcomes.keys()].join(";");
          expect(all).toContain("200");
          expect(all).toContain("502");
        }),
      SEEDS * 300,
    );
  }
};
