// The workspace's plan: `crates/web/src/billing.rs`. Stripe's webhook is in `Webhook.ts`.
import { CallerMiddleware } from "@mergeloop/auth";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Schema from "effect/Schema";
import { group, tool } from "../Agent.ts";
import { Body } from "../Errors.ts";
import { Segment, U32, WorkspaceParams } from "../Wire.ts";

export type AccessView = "new" | "trial" | "subscribed" | "ended";
export const AccessView: Schema.Codec<AccessView> = Schema.Literals([
  "new",
  "trial",
  "subscribed",
  "ended",
]);

export interface PricingView {
  readonly price_usd: number;
  readonly trial_days: number;
  readonly fair_use_prs: number;
  readonly fair_use_jobs: number;
}
export const PricingView: Schema.Codec<PricingView> = Schema.Struct({
  price_usd: U32,
  trial_days: U32,
  fair_use_prs: U32,
  fair_use_jobs: U32,
});

export interface BillingView {
  readonly access: AccessView;
  readonly trial_days_left: number | null;
  readonly seats: ReadonlyArray<string>;
  readonly pricing: PricingView;
  readonly manageable: boolean;
}
export const BillingView: Schema.Codec<BillingView> = Schema.Struct({
  access: AccessView,
  trial_days_left: Schema.NullOr(U32),
  seats: Schema.Array(Schema.String),
  pricing: PricingView,
  manageable: Schema.Boolean,
});

export interface RedirectView {
  readonly url: string;
}
export const RedirectView: Schema.Codec<RedirectView> = Schema.Struct({ url: Schema.String });

export class BillingGroup extends group(
  "billing",
  tool(
    HttpApiEndpoint.get("billing", "/api/w/:id/billing", {
      params: WorkspaceParams,
      success: Schema.NullOr(BillingView),
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_billing",
      effect: "reads",
      description:
        "The workspace's plan: trial or subscription, its seats, and the price. Null when self-hosted. Needs a MergeLoop sign-in.",
    },
  ),
  tool(
    HttpApiEndpoint.post("checkout", "/api/w/:id/billing/checkout", {
      params: WorkspaceParams,
      success: RedirectView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "start_checkout",
      effect: "writes",
      description:
        "A Stripe checkout page to subscribe the workspace, for the user to open. Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.",
    },
  ),
  tool(
    HttpApiEndpoint.post("portal", "/api/w/:id/billing/portal", {
      params: WorkspaceParams,
      success: RedirectView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "open_billing_portal",
      effect: "writes",
      description:
        "A Stripe page where the user manages the workspace's subscription. Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.",
    },
  ),
  tool(
    HttpApiEndpoint.delete("freeSeat", "/api/w/:id/billing/seats/:login", {
      params: { ...WorkspaceParams, login: Segment },
      success: BillingView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "free_seat",
      effect: "destroys",
      description:
        "Frees a seat. The subscription drops it at its next period. Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.",
    },
  ),
) {}
