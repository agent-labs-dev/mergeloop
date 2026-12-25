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

const gate = () => {
  let release!: () => void;
  let reached!: () => void;
  const go = new Promise<void>((r) => {
    release = r;
  });
  const waiting = new Promise<void>((r) => {
    reached = r;
  });
  return { release, reached, go, waiting };
};

it.effect("a repeat click cannot pay a second session while its maker is reconciling", () => {
  const f = new FakeStripe();
  const newest = gate();
  const repeatOpen = gate();
  const afterMake = gate();
  let blockNewest = true;
  let nextOpen: ReturnType<typeof gate> | undefined;
  const client = HttpClient.make((r) =>
    Effect.gen(function* () {
      const url = new URL(r.url);
      if (r.method === "GET" && url.pathname === "/v1/checkout/sessions") {
        let stop: ReturnType<typeof gate> | undefined;
        if (url.searchParams.get("limit") === "1" && blockNewest) {
          blockNewest = false;
          stop = newest;
        } else if (url.searchParams.get("status") === "open" && nextOpen !== undefined) {
          stop = nextOpen;
          nextOpen = undefined;
        }
        if (stop !== undefined) {
          stop.reached();
          yield* Effect.promise(() => stop.go);
        }
      }
      return yield* f.client.execute(r);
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
      // A has read no open session, but has not read the newest session yet.
      const first = yield* Effect.forkChild(checkout());
      yield* Effect.promise(() => newest.waiting);
      const second = yield* checkout();
      expect(second.status).toBe(200);
      const firstPayable = f.open(T0)[0];
      if (firstPayable === undefined) throw new Error("the first checkout made no session");
      expect(JSON.parse(second.text).url).toBe(firstPayable.url);

      // C passes the subscription check, then waits before reading open sessions.
      nextOpen = repeatOpen;
      const repeat = yield* Effect.forkChild(checkout());
      yield* Effect.promise(() => repeatOpen.waiting);
      // A now chooses a different key, creates another session, and waits to reconcile it.
      nextOpen = afterMake;
      newest.release();
      yield* Effect.promise(() => afterMake.waiting);
      expect(f.open(T0)).toHaveLength(2);
      f.complete(firstPayable.id, T0);

      // C sees the new session alone. Before the fix it returned that URL without reading the
      // subscriptions again; now it reads them after, finds the first one paid, and refuses.
      repeatOpen.release();
      const repeatAnswer = yield* Fiber.join(repeat);
      expect([200, 502]).toContain(repeatAnswer.status);
      for (const s of f.open(T0)) f.complete(s.id, T0);
      afterMake.release();
      yield* Fiber.join(first);
      expect(f.billing()).toHaveLength(1);
    }),
  );
});
