// The webhooks: GitHub's, of `crates/web/src/webhook.rs`, and Stripe's, of `billing.rs`. Each
// handler reads the raw body, which its signature covers; GitHub's up to `MAX_BODY_BYTES`.
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import { exempt, group } from "../Agent.ts";

export class WebhooksGroup extends group(
  "webhooks",
  exempt(
    HttpApiEndpoint.post("github", "/webhooks/github", { success: HttpApiSchema.NoContent }),
    "GitHub calls it.",
  ),
  exempt(
    HttpApiEndpoint.post("stripe", "/webhooks/stripe", { success: HttpApiSchema.NoContent }),
    "Stripe calls it.",
  ),
) {}
