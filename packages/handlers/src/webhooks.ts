// The webhooks: Stripe's (`billing::webhook`), here; GitHub's is the Worker's to serve (it needs the
// repository's object), and answers 501 where this package serves the group alone. Neither takes a
// `Caller`: each is signed by its sender.
import { PayloadTooLarge } from "@mergeloop/api/errors";
import { notImplementedPort, WebhooksHandlers } from "@mergeloop/api/handlers";
import type { Billing, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";
import { billingDeps, stripeWebhook } from "./billing.ts";
import { onOneClock } from "./OneClock.ts";
import type { Stripe } from "./Stripe.ts";

const later = notImplementedPort("webhooks");

/**
 * The body's bytes, as axum's `Bytes` buffers them: past the route's limit, 413 with axum's
 * words, as `bodyText` of `@mergeloop/api/errors` answers it for text. Signed bytes stay bytes.
 */
const bodyBytes = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.catch(request.arrayBuffer, (e) =>
    e.reason._tag === "RequestParseError" && e.reason.reason === "BodyTooLarge"
      ? Effect.fail(
          new PayloadTooLarge({
            message: "Failed to buffer the request body: length limit exceeded",
          }),
        )
      : Effect.die(e),
  ).pipe(Effect.map((b) => new Uint8Array(b)));

/**
 * Stripe's webhook, as one route of the webhooks' port: whoever serves the group (here, with
 * GitHub's at 501; the Worker, beside GitHub's real one) serves this as its `stripe`.
 */
export const stripeRoute: Effect.Effect<
  ReturnType<typeof notImplementedPort<"webhooks">>["stripe"],
  never,
  Billing | Workspaces | Stripe
> = Effect.map(
  billingDeps,
  (d) =>
    ({ request }) =>
      Effect.gen(function* () {
        const body = yield* bodyBytes(request);
        yield* stripeWebhook(d, request.headers["stripe-signature"] ?? "", body);
      }),
);

export const WebhooksLive: Layer.Layer<WebhooksHandlers, never, Billing | Workspaces | Stripe> =
  Layer.effect(
    WebhooksHandlers,
    Effect.map(stripeRoute, (stripe) =>
      onOneClock(WebhooksHandlers.of({ github: later.github, stripe })),
    ),
  );
