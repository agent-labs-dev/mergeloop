import { it } from "@effect/vitest";
import { Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { expect } from "vitest";
import { Stripe } from "../src/Stripe.ts";
import { CONFIG, FakeStripe } from "./fakeStripe.ts";
import { app, req, session, T0 } from "./support.ts";

it.effect("same-second list ties cannot leave two payable checkout sessions", () => {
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
      const response = yield* f.client.execute(r);
      if (
        r.method === "GET" &&
        url.pathname === "/v1/checkout/sessions" &&
        url.searchParams.get("status") === "open"
      ) {
        const body = (yield* response.json) as {
          data: Array<{ id: string; created: number }>;
          has_more: boolean;
        };
        // Stripe orders by created (whole seconds); the tie order is unspecified.
        // Use a fixed reverse of the fake's private sequence order within ties.
        // This stays immediately consistent and descending by created.
        body.data.sort((a, b) => b.created - a.created || a.id.localeCompare(b.id));
        return HttpClientResponse.fromWeb(r, Response.json(body));
      }
      return response;
    }),
  );
  const a = app({
    stripeApi: f,
    stripe: Stripe.layer(CONFIG).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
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
      const secondCall = yield* Effect.forkChild(checkout());
      // A serialized implementation may wait for the first request: release it then too.
      yield* Effect.raceFirst(
        Effect.asVoid(Fiber.await(secondCall)),
        Effect.promise(() => new Promise<void>((r) => setTimeout(r, 2_000))),
      );
      resume();
      const second = yield* Fiber.join(secondCall);
      expect([200, 502]).toContain(second.status);
      const firstAnswer = yield* Fiber.join(first);
      expect([200, 502]).toContain(firstAnswer.status);
      // Completing every still-payable session must bill the workspace only once.
      expect(
        new Set(f.open(T0).map((s) => Math.floor(s.createdAt / 1000))).size,
      ).toBeLessThanOrEqual(1);
      for (const s of f.open(T0)) f.complete(s.id, T0);
      expect(f.billing().length).toBeLessThanOrEqual(1);
    }),
  );
});
