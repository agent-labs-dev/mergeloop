import { it } from "@effect/vitest";
import { Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import { expect } from "vitest";
import { Stripe } from "../src/Stripe.ts";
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
