// Wrong billing the walk, or the suite, must reject, each answering most routes right: Stripe's
// webhook parsed before its signature is checked; the event's payload stored as the
// subscription's state; a checkout's create sent again with no idempotency key, on a list of open
// sessions that lags a create; Stripe failing
// taken as Stripe saying no; a refusal sent again. And three wrong in one rule of the second
// round each: whether a subscription bills taken from the store; the webhook saving what it reads
// over a newer subscription; the seat sync's hold let go before Stripe is called.
import { BadRequest, Unauthorized } from "@mergeloop/api/errors";
import { notImplementedPort, WebhooksHandlers } from "@mergeloop/api/handlers";
import { StripeLedger } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { billingDeps, stripeWebhook } from "../../src/billing.ts";
import { onOneClock, Stripe, withBudget } from "../../src/index.ts";
import { CONFIG, type FakeStripe } from "../fakeStripe.ts";

const later = notImplementedPort("webhooks");

/** The webhooks' port with Stripe's route as `stripe` makes it, over the real deps. */
const webhooksWith = (
  stripe: (
    d: Effect.Success<typeof billingDeps>,
    signature: string,
    body: Uint8Array,
  ) => Effect.Effect<void, unknown>,
) =>
  Layer.effect(
    WebhooksHandlers,
    Effect.map(billingDeps, (d) =>
      onOneClock(
        WebhooksHandlers.of({
          github: later.github,
          stripe: ({ request }) =>
            Effect.flatMap(Effect.orDie(request.arrayBuffer), (b) =>
              stripe(d, request.headers["stripe-signature"] ?? "", new Uint8Array(b)),
            ) as never,
        }),
      ),
    ),
  ) as unknown as Layer.Layer<never, never, never>;

const parse = (body: Uint8Array) =>
  Effect.try({
    try: () => JSON.parse(new TextDecoder().decode(body)) as Record<string, never>,
    catch: () => new BadRequest({ message: "not JSON" }),
  });

/** Reads the body as JSON first, then checks the signature: an unsigned body that is no JSON, 400. */
export const parsesBeforeVerifying = webhooksWith((d, signature, body) =>
  Effect.andThen(parse(body), stripeWebhook(d, signature, body)),
);

/** Checks the signature, then stores the subscription as the event's payload has it. */
export const storesThePayload = webhooksWith((d, signature, body) =>
  Effect.gen(function* () {
    const stripe = Option.getOrThrow(d.stripe);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    if (!(yield* stripe.verify(signature, body, now))) {
      return yield* new Unauthorized({ message: "bad signature" });
    }
    const object = (yield* parse(body)).data as unknown as Record<string, never>;
    const s = object.object as unknown as {
      id: string;
      customer: string;
      status: string;
      items: { data: Array<{ id: string; quantity: number }> };
      metadata?: { installation_id?: string };
    };
    const id = Number(s.metadata?.installation_id);
    if (!Number.isSafeInteger(id)) return;
    yield* Effect.orDie(
      d.billing.setSubscription(id, {
        id: s.id,
        customer: s.customer,
        item: s.items.data[0]?.id ?? "",
        status: s.status,
        quantity: s.items.data[0]?.quantity ?? 1,
        trialEnd: Option.none(),
      }),
    );
  }),
);

/** The live layer over `fake`, each request passed through `wrap` on its way. */
const over = (
  fake: FakeStripe,
  wrap: (
    request: Parameters<HttpClient.HttpClient["execute"]>[0],
    send: typeof fake.client.execute,
  ) => ReturnType<typeof fake.client.execute>,
) =>
  Stripe.layer(CONFIG).pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => wrap(request, (r) => fake.client.execute(r))),
      ),
    ),
  );

/** Sends a create, and each retry of it, under a key of its own: as good as none. */
export const createsWithoutKey = (fake: FakeStripe) =>
  over(fake, (request, send) =>
    send(
      request.headers["idempotency-key"] === undefined
        ? request
        : HttpClientRequest.setHeader(request, "idempotency-key", crypto.randomUUID()),
    ),
  );

/**
 * `createsWithoutKey`, and a list of open sessions that does not show the newest made yet, once:
 * a session made is seen by the next read but one. With keys, a create sent again gets the first
 * back and nothing lags; without, the second made is not seen to expire the first by.
 */
export const createsWithoutKeyOnALaggingList = (fake: FakeStripe) => {
  let unseen: string | undefined;
  const rebuilt = (
    request: Parameters<HttpClient.HttpClient["execute"]>[0],
    status: number,
    body: unknown,
  ) =>
    HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  return over(fake, (request, send) => {
    const url = new URL(request.url);
    const keyless =
      request.headers["idempotency-key"] === undefined
        ? request
        : HttpClientRequest.setHeader(request, "idempotency-key", crypto.randomUUID());
    if (url.pathname !== "/v1/checkout/sessions") return send(keyless);
    return Effect.flatMap(send(keyless), (res) =>
      Effect.map(res.text, (text) => {
        const body = JSON.parse(text) as { id?: string; data?: Array<{ id: string }> };
        if (request.method === "POST" && res.status === 200) unseen = body.id;
        else if (url.searchParams.get("status") === "open" && Array.isArray(body.data)) {
          body.data = body.data.filter((s) => s.id !== unseen);
          unseen = undefined;
        }
        return rebuilt(request, res.status, body);
      }),
    );
  });
};

/** Takes a 5xx from Stripe as its refusal: a 400, never sent again. */
export const fiveHundredIsNo = (fake: FakeStripe) =>
  over(fake, (request, send) =>
    Effect.flatMap(send(request), (res) =>
      res.status < 500
        ? Effect.succeed(res)
        : Effect.map(res.text, (text) =>
            HttpClientResponse.fromWeb(
              request,
              new Response(text, { status: 400, headers: { "content-type": "application/json" } }),
            ),
          ),
    ),
  );

/** Sends a refused request twice more, as a client that retries a 4xx would. */
export const retriesRefusals = (fake: FakeStripe) =>
  over(fake, (request, send) =>
    Effect.flatMap(send(request), (res) =>
      res.status >= 400 && res.status < 500
        ? Effect.andThen(send(request), send(request))
        : Effect.succeed(res),
    ),
  );

/** Whether a customer has a subscription that bills, as the store says it, not Stripe. */
export const trustsTheStore = (fake: FakeStripe) =>
  Layer.effect(
    Stripe,
    Effect.map(Effect.service(Stripe), (s) =>
      Option.map(s, (api) => ({ ...api, subscriptionsOf: () => Effect.succeed([]) })),
    ),
  ).pipe(Layer.provide(fake.layer()));

/**
 * Stripe's webhook as the Rust's: the event's subscription, as Stripe has it, saved over whatever
 * the workspace's is, newer or not.
 */
export const storesWhatItReads = webhooksWith((d, signature, body) =>
  Effect.gen(function* () {
    const stripe = Option.getOrThrow(d.stripe);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    if (!(yield* stripe.verify(signature, body, now))) {
      return yield* new Unauthorized({ message: "bad signature" });
    }
    const event = (yield* parse(body)) as unknown as { data: { object: { id: string } } };
    const found = yield* Effect.orDie(stripe.subscription(event.data.object.id));
    if (Option.isNone(found.installationId)) return;
    yield* Effect.orDie(d.billing.setSubscription(found.installationId.value, found.subscription));
  }).pipe(withBudget(9, 15_000)),
);

/** The seat sync's hold, let go the moment it is taken. */
export const releasesTheHoldEarly = (ledger: Context.Service.Shape<typeof StripeLedger>) =>
  StripeLedger.of({
    ...ledger,
    holdSeatSync: (holder, now, until) =>
      Effect.tap(ledger.holdSeatSync(holder, now, until), (held) =>
        held ? ledger.releaseSeatSync(holder) : Effect.void,
      ),
  });
