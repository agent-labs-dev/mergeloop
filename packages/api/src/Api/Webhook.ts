// GitHub's webhook: `crates/web/src/webhook.rs`. The handler reads the raw body, which its
// signature covers, up to `MAX_BODY_BYTES`.
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import { exempt, group } from "../Agent.ts";

export class WebhookGroup extends group(
  "webhook",
  exempt(
    HttpApiEndpoint.post("receive", "/webhooks/github", { success: HttpApiSchema.NoContent }),
    "GitHub calls it.",
  ),
) {}
